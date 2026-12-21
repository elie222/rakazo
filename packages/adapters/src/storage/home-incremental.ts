import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { ObjectStorage } from "@rakazo/adapter-kit";
import { openArtifact, sealArtifact } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import { HomeArchiveError, READ_CHUNK } from "./home-archive.js";
import { compressHome, decodeHome } from "./home-blocks.js";
import type { StoredHome } from "./home-records.js";
import { uploadParts } from "./object-storage-common.js";

/** Restrict new-format writes to one workspace during a pilot. Readers always support both formats. */
export function incrementalHomes(setting: string | undefined) {
  if (setting === "true") return () => true;
  if (!setting || !/^sha256:[0-9a-f]{64}$/.test(setting)) return () => false;
  return (homeKey: string) =>
    setting === `sha256:${createHash("sha256").update(homeKey).digest("hex")}`;
}

// Each revision depends only on its own parts and one same-day baseline. No chains.
// The sweep can protect both owners from revision names without decrypting homes.
export function blockOwners(revision: string) {
  const match = /^(rev-\d+-[a-f0-9]{32})-b1-(rev-\d+-[a-f0-9]{32})$/.exec(revision);
  if (match) return { own: match[1]!, base: match[2]! };
}

export async function planBlocks(previous: string | null, source?: AsyncIterable<Uint8Array>) {
  const own = `rev-${Date.now()}-${randomUUID().replaceAll("-", "")}`;
  const owners = previous && blockOwners(previous);
  const day = (id: string) => Math.floor(Number(id.split("-")[1]) / 86400000);
  const known = new Map<string, Part>();
  const displaced = new Set<string>();
  let base = own;
  if (owners && source && day(owners.base) === day(own)) {
    const parts = (await bestEffort("read previous workspace index", index(source))) ?? [];
    // A large file added after the first save would otherwise upload on every edit.
    // Keep the current owner for small edits and manifests without sizes.
    for (const part of parts) known.set(part.hash, part);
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
  return { revision: `${own}-b1-${base}`, known, displaced };
}

export type BlockPlan = Awaited<ReturnType<typeof planBlocks>>;

const maxPart = 8 * 1024 ** 2;
const manifest = z
  .array(
    z.object({
      id: z.string().uuid(),
      hash: z.string().regex(/^[0-9a-f]{64}$/),
      baseline: z.boolean(),
      repeated: z.boolean().optional(),
      storedBytes: z.number().int().positive().optional(),
      bytes: z.number().int().positive().max(maxPart).optional(),
    }),
  )
  .max(200000);
type Part = z.infer<typeof manifest>[number];

async function index(source: AsyncIterable<Uint8Array>) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > 32 * 1024 ** 2) throw new HomeArchiveError("Oversized backup index");
    chunks.push(Buffer.from(chunk));
  }
  return manifest.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

function path(stored: StoredHome, owner: string, id: string) {
  return `homes/${stored.storageId}/blocks/${owner}/${id}`;
}

// Check only the two possible owner prefixes. Downloading an entire workspace
// during a restore request would duplicate the work of the next wake.
export async function blocksPresent(
  storage: Pick<ObjectStorage, "list">,
  stored: StoredHome,
  owners: NonNullable<ReturnType<typeof blockOwners>>,
  source: AsyncIterable<Uint8Array>,
) {
  const parts = await index(source);
  for (const owner of new Set([owners.base, owners.own])) {
    const missing = new Map(
      parts
        .filter((part) => (part.baseline ? owners.base : owners.own) === owner)
        .map((part) => [path(stored, owner, part.id), part.storedBytes] as const),
    );
    if (!missing.size) continue;
    for await (const object of storage.list(path(stored, owner, ""))) {
      const expected = missing.get(object.key);
      // Older indexes and some storage listings omit the sealed length.
      if (
        object.size === 0 ||
        (expected !== undefined && object.size !== undefined && expected !== object.size)
      )
        continue;
      missing.delete(object.key);
      if (!missing.size) break;
    }
    if (missing.size) return false;
  }
  return parts.length > 0;
}

export async function* readBlocks(
  storage: Pick<ObjectStorage, "get" | "put">,
  stored: StoredHome,
  revision: string,
  source: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
) {
  const owners = blockOwners(revision);
  if (!owners) return yield* source;
  const read = async (part: Part) => {
    const chunks: Buffer[] = [];
    signal?.throwIfAborted();
    const key = path(stored, part.baseline ? owners.base : owners.own, part.id);
    const bytes = openArtifact(async () => stored.key, key, storage.get(key, signal));
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of decodeHome(bytes, signal)) {
      size += chunk.length;
      if (size > maxPart) throw new HomeArchiveError("Oversized backup part");
      hash.update(chunk);
      chunks.push(chunk);
    }
    if (hash.digest("hex") !== part.hash) throw new HomeArchiveError("Incorrect backup part");
    return chunks;
  };
  // Bound decoded data to three 8 MiB parts, even if the first read stalls.
  // Finish all requests before returning an error or starting the next batch.
  const parts = await index(source);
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
      if (batch.length === 3) break;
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
export async function* homePartGroups(source: AsyncIterable<Buffer>) {
  let chunks: Buffer[] = [];
  let size = 0;
  let consecutive = 0;
  for await (const chunk of source) {
    const full = chunk.length === READ_CHUNK;
    if (full && consecutive === 1 && chunks.length > 1) {
      const first = chunks.pop()!;
      yield chunks;
      chunks = [first];
      size = first.length;
    }
    if (size + chunk.length > maxPart || (!full && consecutive >= 2)) {
      yield chunks;
      chunks = [];
      size = 0;
    }
    consecutive = full ? consecutive + 1 : 0;
    chunks.push(chunk);
    size += chunk.length;
  }
  if (size) yield chunks;
}

export async function writeBlocks(
  storage: Pick<ObjectStorage, "get" | "put">,
  stored: StoredHome,
  { revision, known, displaced }: BlockPlan,
  source: AsyncIterable<Buffer>,
  signal?: AbortSignal,
) {
  const owners = blockOwners(revision)!;
  let bytes = 0;
  let reused = 0;
  const upload = async (chunks: Buffer[]) => {
    const chunk = Buffer.concat(chunks);
    signal?.throwIfAborted();
    const hash = createHash("sha256").update(chunk).digest("hex");
    const existing = known.get(hash);
    if (existing) {
      reused += chunk.length;
      existing.bytes ??= chunk.length;
      return existing;
    }
    const id = randomUUID();
    const key = path(stored, owners.own, id);
    const sealed = sealArtifact(stored.key, key, compressHome(Readable.from([chunk])));
    async function* measured() {
      for await (const piece of sealed) {
        part.storedBytes += piece.length;
        yield piece;
      }
    }
    const part = {
      id,
      hash,
      bytes: chunk.length,
      storedBytes: 0,
      baseline: owners.own === owners.base,
      repeated: chunk.length >= READ_CHUNK && displaced.has(hash) ? true : undefined,
    };
    // Reserve the hash before yielding. A failed write rejects the entire
    // upload, so a duplicate can safely reference this in-flight part.
    known.set(hash, part);
    await storage.put(key, measured(), signal);
    bytes += part.storedBytes;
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
  return {
    bytes,
    reused,
    source: Readable.from([Buffer.from(JSON.stringify(manifest.parse(entries)))]),
  };
}
