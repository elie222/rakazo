import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { ObjectStorage } from "@rakazo/adapter-kit";
import { mapConcurrent } from "@rakazo/core";
import { openArtifact, sealArtifact } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import type { ArchiveChunk } from "./home-archive.js";
import {
  HomeArchiveError,
  MAX_PART_BYTES,
  PART_BOUNDARY,
  READ_CHUNK,
  StoredPart,
} from "./home-archive.js";
import { compressHome, decodeHome } from "./home-blocks.js";
import type { StoredHome } from "./home-records.js";
import type { PartGroup, SaveProgress } from "./home-save-progress.js";
import { uploadParts } from "./object-storage-common.js";

/** Restrict new-format writes to one workspace during a pilot. Readers always support both formats. */
export function incrementalHomes(setting: string | undefined) {
  if (setting === "true") return () => true;
  if (!setting || !/^sha256:[0-9a-f]{64}$/.test(setting)) return () => false;
  return (homeKey: string) =>
    setting === `sha256:${createHash("sha256").update(homeKey).digest("hex")}`;
}

/** Names a save, and the group of parts it writes, by when it started. */
export const REVISION_ID = /^rev-\d+-[a-f0-9]{32}$/;
export const newRevisionId = () => `rev-${Date.now()}-${randomUUID().replaceAll("-", "")}`;
export const revisionTime = (id: string) => Number(id.split("-")[1]);

// Each revision depends only on its own parts and one same-day baseline. No chains.
// The sweep can protect both owners from revision names without decrypting homes.
export function blockOwners(revision: string) {
  const match = /^(rev-\d+-[a-f0-9]{32})-b1-(rev-\d+-[a-f0-9]{32})$/.exec(revision);
  if (match) return { own: match[1]!, base: match[2]! };
}

export async function planBlocks(
  storage: Pick<ObjectStorage, "get" | "list">,
  stored: StoredHome,
  revision: string | null,
  source?: AsyncIterable<Uint8Array>,
  /** Given for an export that can be interrupted and continued. */
  { own = newRevisionId(), progress }: { own?: string; progress?: SaveProgress } = {},
) {
  const owners = revision ? blockOwners(revision) : undefined;
  const day = (id: string) => Math.floor(revisionTime(id) / 86400000);
  const known = new Map<string, Part>();
  const displaced = new Set<string>();
  let base = own;
  let previous: Part[] = [];
  if (owners && source)
    previous =
      (await bestEffort(
        "read previous workspace index",
        readBlockIndex(source).then(async (all) => {
          // Upload a lost or truncated part again, since a later save would not read it back.
          const missing = await missingParts(storage, stored, owners, all);
          return all.filter((part) => !missing.has(partKey(stored, owners, part)));
        }),
      )) ?? [];
  if (owners && day(owners.base) === day(own)) {
    // A large file added after the first save would otherwise upload on every edit.
    // Keep the current owner for small edits and manifests without sizes.
    for (const part of previous) known.set(part.hash, { ...part });
    let balance = 0;
    for (const part of known.values()) {
      if (part.bytes === undefined) {
        balance = 0;
        break;
      }
      balance += part.baseline ? part.bytes : -part.bytes;
    }
    base = balance <= -READ_CHUNK ? owners.own : owners.base;
    let retained = 0;
    let repeated = 0;
    for (const part of known.values()) {
      if ((part.baseline ? owners.base : owners.own) === base) {
        retained += part.bytes ?? 0;
        part.baseline = true;
      } else {
        if (part.repeated) repeated += part.bytes ?? 0;
        displaced.add(part.hash);
        known.delete(part.hash);
      }
    }
    // Two substantial, stable groups would otherwise keep displacing each
    // other. Repack once when four more such rewrites would pay for it.
    if (repeated >= READ_CHUNK && repeated * 4 >= retained) {
      known.clear();
      displaced.clear();
      base = own;
    }
  }
  // A new day is always published, so an unchanged workspace still gets its recovery point.
  const comparable = base !== own;
  const earlier = progress?.earlier ?? [];
  const [largest] = earlier;
  // A revision can reference one earlier group. Take the unfinished save's unless it is small
  // beside the published one, then copy the other's parts within storage.
  const unfinished = partBytes(earlier.flatMap((group) => group.parts));
  const resumed = !!largest && unfinished * 4 > partBytes(known.values());
  if (resumed) {
    progress?.resume(largest);
    known.clear();
    displaced.clear();
    for (const part of largest.parts) known.set(part.hash, { ...part, baseline: true });
    base = largest.owner;
  }
  const stock =
    owners || largest ? new StoredParts(storage, stored, owners, previous, earlier) : undefined;
  /** New parts join the resumed group, so any number of interruptions still leaves one. */
  const writer = resumed ? base : own;
  return {
    revision: `${own}-b1-${base}`,
    known,
    displaced,
    previous,
    comparable,
    stock,
    resumed,
    writer,
    progress,
  };
}

export type BlockPlan = Awaited<ReturnType<typeof planBlocks>>;

const READ_CONCURRENCY = 3;
export const manifest = z
  .array(
    z.object({
      id: z.string().uuid(),
      hash: z.string().regex(/^[0-9a-f]{64}$/),
      baseline: z.boolean(),
      repeated: z.boolean().optional(),
      storedBytes: z.number().int().positive().optional(),
      bytes: z.number().int().positive().max(MAX_PART_BYTES).optional(),
    }),
  )
  .max(200000);
export type Part = z.infer<typeof manifest>[number];

export const partBytes = (parts: Iterable<Part>) => {
  let bytes = 0;
  for (const part of parts) bytes += part.bytes ?? 0;
  return bytes;
};

export async function readJson(source: AsyncIterable<Uint8Array>): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > 32 * 1024 ** 2) throw new HomeArchiveError("Oversized backup index");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function readBlockIndex(source: AsyncIterable<Uint8Array>) {
  return manifest.parse(await readJson(source));
}

function path(stored: StoredHome, owner: string, id: string) {
  return `homes/${stored.storageId}/blocks/${owner}/${id}`;
}

type Owners = NonNullable<ReturnType<typeof blockOwners>>;

export function partKey(stored: StoredHome, owners: Owners, part: Part) {
  return path(stored, part.baseline ? owners.base : owners.own, part.id);
}

// List only the two possible owner prefixes. Reading the parts themselves
// would cost as much as downloading the entire workspace.
export async function missingParts(
  storage: Pick<ObjectStorage, "list">,
  stored: StoredHome,
  owners: Owners,
  parts: Part[],
) {
  const missing = new Map<string, Part>();
  const ownerCounts = new Map<string, number>();
  for (const part of parts) {
    const owner = part.baseline ? owners.base : owners.own;
    const key = path(stored, owner, part.id);
    if (missing.has(key)) continue;
    missing.set(key, part);
    ownerCounts.set(owner, (ownerCounts.get(owner) ?? 0) + 1);
  }
  await Promise.all(
    [...ownerCounts].map(async ([owner, count]) => {
      let left = count;
      for await (const object of storage.list(path(stored, owner, ""))) {
        const expected = missing.get(object.key);
        if (!expected) continue;
        // Older indexes and some storage listings omit the sealed length.
        if (
          object.size !== 0 &&
          (expected.storedBytes === undefined ||
            object.size === undefined ||
            expected.storedBytes === object.size)
        )
          missing.delete(object.key);
        if (!--left) break;
      }
    }),
  );
  return missing;
}

export async function blocksPresent(
  storage: Pick<ObjectStorage, "list">,
  stored: StoredHome,
  owners: Owners,
  source: AsyncIterable<Uint8Array>,
) {
  const parts = await readBlockIndex(source);
  return parts.length > 0 && !(await missingParts(storage, stored, owners, parts)).size;
}

/**
 * Compares a staged archive with a stored index by content hash, without downloading the parts.
 * Resolves to the archive's length when they match and every part is still stored.
 */
export async function matchesBlocks(
  storage: Pick<ObjectStorage, "list">,
  stored: StoredHome,
  owners: Owners,
  source: AsyncIterable<Buffer>,
  previous: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
) {
  const parts = await readBlockIndex(previous);
  let position = 0;
  let bytes = 0;
  for await (const chunks of homePartGroups(source)) {
    signal?.throwIfAborted();
    if (chunks instanceof StoredPart || partHash(chunks) !== parts[position++]?.hash) return;
    for (const chunk of chunks) bytes += chunk.length;
  }
  if (!parts.length || position !== parts.length) return;
  if ((await missingParts(storage, stored, owners, parts)).size) return;
  return bytes;
}

function partHash(chunks: readonly Uint8Array[]) {
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  return hash.digest("hex");
}

/** A stored part could not be read or matched, so its file has to come from the computer. */
export class StoredPartError extends Error {}

/**
 * The parts of the previous save and of those since interrupted, offered to an export so it can
 * leave them out.
 * A revision can reference one earlier group of parts; the save copies any others within storage.
 */
export class StoredParts {
  private readonly parts = new Map<string, { part: Part; owners: Owners }>();

  constructor(
    private readonly storage: Pick<ObjectStorage, "get">,
    private readonly stored: StoredHome,
    owners: Owners | undefined,
    parts: readonly Part[],
    unfinished: readonly PartGroup[] = [],
  ) {
    if (owners) for (const part of parts) this.parts.set(part.hash, { part: { ...part }, owners });
    for (const { owner, parts } of unfinished)
      for (const part of parts)
        this.parts.set(part.hash, { part, owners: { own: owner, base: owner } });
  }

  hashes() {
    return [...this.parts.values()].flatMap(({ part }) => (part.bytes ? [part.hash] : []));
  }

  /** The stored part with this hash, or undefined unless it has exactly `length` bytes. */
  part(hash: string, length: number) {
    if (this.parts.get(hash)?.part.bytes === length) return new StoredPart(hash, length);
  }

  async read(hash: string, signal?: AbortSignal) {
    const found = this.parts.get(hash);
    if (!found) throw new StoredPartError("Unknown backup part");
    try {
      return await readPart(this.storage, this.stored, found.owners, found.part, signal);
    } catch (error) {
      signal?.throwIfAborted();
      throw new StoredPartError("Unreadable backup part", { cause: error });
    }
  }
}

async function readPart(
  storage: Pick<ObjectStorage, "get">,
  stored: StoredHome,
  owners: Owners,
  part: Part,
  signal?: AbortSignal,
) {
  const chunks: Buffer[] = [];
  signal?.throwIfAborted();
  const key = partKey(stored, owners, part);
  const bytes = openArtifact(async () => stored.key, key, storage.get(key, signal));
  let size = 0;
  for await (const chunk of decodeHome(bytes, signal)) {
    size += chunk.length;
    if (size > MAX_PART_BYTES) throw new HomeArchiveError("Oversized backup part");
    chunks.push(chunk);
  }
  if (partHash(chunks) !== part.hash) throw new HomeArchiveError("Incorrect backup part");
  return chunks;
}

/**
 * Reads back the index and only the parts this save wrote. Each reused part was read back by the
 * save that wrote it earlier the same day.
 */
export async function checkWrittenBlocks(
  storage: Pick<ObjectStorage, "get">,
  stored: StoredHome,
  revision: string,
  { entries, written }: { entries: Part[]; written: Part[] },
  source: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
) {
  if (JSON.stringify(await readBlockIndex(source)) !== JSON.stringify(manifest.parse(entries)))
    throw new HomeArchiveError("Incorrect backup index");
  const owners = blockOwners(revision)!;
  await mapConcurrent(written, READ_CONCURRENCY, async (part) => {
    await readPart(storage, stored, owners, part, signal);
  });
}

export async function* readBlocks(
  storage: Pick<ObjectStorage, "get">,
  stored: StoredHome,
  revision: string,
  source: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
) {
  const owners = blockOwners(revision);
  if (!owners) return yield* source;
  const read = (part: Part) => readPart(storage, stored, owners, part, signal);
  // Bound decoded data to three 8 MiB parts, even if the first read stalls.
  // Finish all requests before returning an error or starting the next batch.
  const parts = await readBlockIndex(source);
  for (let i = 0; i < parts.length; ) {
    // A shared payload can occur on both sides of a file header. Only share
    // reads of the same object with the same expected digest within this batch.
    const batch: Part[] = [];
    const slot = (part: Part) =>
      batch.findIndex(
        (p) => p.id === part.id && p.baseline === part.baseline && p.hash === part.hash,
      );
    let end = i;
    for (; end < parts.length; end++) {
      const part = parts[end]!;
      if (slot(part) >= 0) continue;
      if (batch.length === READ_CONCURRENCY) break;
      batch.push(part);
    }
    const results = await Promise.allSettled(batch.map(read));
    for (; i < end; i++) {
      signal?.throwIfAborted();
      const part = parts[i]!;
      const position = slot(part);
      const result = results[position]!;
      if (result.status === "rejected") throw result.reason;
      yield* result.value;
    }
  }
}

// Batch isolated full reads with their headers. Only separate runs of two or more
// full reads, so small edits leave large payloads reusable without a part per header.
// Between part boundaries is one file, split only by size, as the computer splits it.
export async function* homePartGroups(source: AsyncIterable<ArchiveChunk>) {
  let chunks: Buffer[] = [];
  let size = 0;
  let consecutive = 0;
  let ownParts = false;
  for await (const chunk of source) {
    if (chunk instanceof StoredPart || chunk === PART_BOUNDARY) {
      if (size) yield chunks;
      chunks = [];
      size = 0;
      consecutive = 0;
      if (chunk instanceof StoredPart) yield chunk;
      else ownParts = !ownParts;
      continue;
    }
    const full = !ownParts && chunk.length === READ_CHUNK;
    if (full && consecutive === 1 && chunks.length > 1) {
      const first = chunks.pop()!;
      yield chunks;
      chunks = [first];
      size = first.length;
    }
    if (size + chunk.length > MAX_PART_BYTES || (!full && consecutive >= 2)) {
      yield chunks;
      chunks = [];
      size = 0;
    }
    consecutive = full ? consecutive + 1 : 0;
    chunks.push(chunk);
    size += chunk.length;
    // Store a finished part now, not once the computer sends more of the file.
    if (ownParts && size === MAX_PART_BYTES) {
      yield chunks;
      chunks = [];
      size = 0;
    }
  }
  if (size) yield chunks;
}

export async function writeBlocks(
  storage: Pick<ObjectStorage, "get" | "put">,
  stored: StoredHome,
  { revision, known, displaced, previous, comparable, stock, writer, progress }: BlockPlan,
  source: AsyncIterable<ArchiveChunk>,
  signal?: AbortSignal,
) {
  const owners = blockOwners(revision)!;
  let bytes = 0;
  let reused = 0;
  const written: Part[] = [];
  let digestible = true;
  // While the archive repeats the previous one, leave out what this revision cannot reference.
  // Only a difference needs those parts, and storage already has them.
  let repeats = comparable;
  const postponed: { position: number; part: StoredPart }[] = [];
  const upload = async (group: Buffer[] | StoredPart, partNumber: number) => {
    signal?.throwIfAborted();
    if (group instanceof StoredPart) digestible = false;
    const hash = group instanceof StoredPart ? group.hash : partHash(group);
    const length =
      group instanceof StoredPart ? group.length : group.reduce((n, chunk) => n + chunk.length, 0);
    const position = partNumber - 1;
    repeats &&= previous[position]?.hash === hash;
    const existing = known.get(hash);
    if (existing) {
      reused += length;
      existing.bytes ??= length;
      return existing;
    }
    if (repeats) {
      postponed.push({ position, part: new StoredPart(hash, length) });
      return previous[position]!;
    }
    return store(group, hash, length);
  };
  const store = async (group: Buffer[] | StoredPart, hash: string, length: number) => {
    // Read before writing, so an unreadable part is never mistaken for a failed upload.
    const chunks = group instanceof StoredPart ? await stock?.read(hash, signal) : group;
    if (!chunks) throw new StoredPartError("Unknown backup part");
    const again = known.get(hash);
    if (again) return again;
    const id = randomUUID();
    const key = path(stored, writer, id);
    const sealed = sealArtifact(
      stored.key,
      key,
      compressHome(Readable.from([Buffer.concat(chunks)])),
    );
    async function* measured() {
      for await (const piece of sealed) {
        part.storedBytes += piece.length;
        yield piece;
      }
    }
    const part = {
      id,
      hash,
      bytes: length,
      storedBytes: 0,
      baseline: writer === owners.base,
      repeated: length >= READ_CHUNK && displaced.has(hash) ? true : undefined,
    };
    // Reserve the hash before yielding. A failed write rejects the entire
    // upload, so a duplicate can safely reference this in-flight part.
    known.set(hash, part);
    await storage.put(key, measured(), signal);
    bytes += part.storedBytes;
    if (progress) {
      // Read back now, not at the end, so an interrupted save never repeats the check.
      await readPart(storage, stored, owners, part, signal);
      progress.add(part);
    } else written.push(part);
    return part;
  };
  const groups = homePartGroups(source);
  let entries: Part[];
  try {
    entries = await uploadParts([], groups, upload);
  } finally {
    await groups.return(undefined);
  }
  signal?.throwIfAborted();
  const unchanged = repeats && entries.length === previous.length;
  if (!unchanged)
    await mapConcurrent(postponed, READ_CONCURRENCY, async ({ position, part }) => {
      entries[position] = await store(part, part.hash, part.length);
    });
  return {
    bytes,
    reused,
    entries,
    written,
    verified: !!progress,
    /** Every byte passed through here, so the archive has a digest to compare with. */
    digestible,
    unchanged,
    source: Readable.from([Buffer.from(JSON.stringify(manifest.parse(entries)))]),
  };
}
