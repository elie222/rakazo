import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type {
  AdapterContext,
  ArtifactPut,
  ArtifactStore,
  ArtifactStreamPut,
  NotificationMessage,
  NotificationProvider,
} from "@rakazo/adapter-kit";
import type { ContentKeyRing } from "@rakazo/db";
import {
  artifactKeyId,
  ContentDecryptionError,
  isSealedArtifact,
  openArtifact,
  sealArtifact,
} from "@rakazo/db";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW;
const HEAD_BYTES = 512;
const BOUNDED_READ_CHUNK = 64 * 1024;
const LOCAL_ARTIFACT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function assertLocalArtifactLocation(spaceId: string, id: string) {
  if (
    !LOCAL_ARTIFACT_ID.test(id) ||
    !spaceId ||
    spaceId === "." ||
    spaceId === ".." ||
    /[/\\:]/.test(spaceId) ||
    spaceId.includes("\0") ||
    (process.platform === "win32" && /[. ]$/.test(spaceId))
  )
    throw new Error("Invalid local artifact location");
}

export type ArtifactKeys = Pick<ContentKeyRing, "current" | "byId" | "encryptWrites">;

export async function readBoundedArtifact(
  source: AsyncIterable<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError("Invalid artifact read limit");
  const parts: Uint8Array[] = [];
  let length = 0;
  for await (const part of source) {
    signal.throwIfAborted();
    if (part.length > maxBytes - length) throw new Error("Artifact exceeds bounded read limit");
    parts.push(part);
    length += part.length;
  }
  // A sealed read only succeeds after the final authentication tag.
  signal.throwIfAborted();
  const bytes = Buffer.concat(parts, length);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function* once(bytes: Uint8Array) {
  yield bytes;
}

async function readHead(handle: FileHandle): Promise<Buffer> {
  const head = Buffer.alloc(HEAD_BYTES);
  const { bytesRead } = await handle.read(head, 0, HEAD_BYTES, 0);
  return head.subarray(0, bytesRead);
}

/** Opens a file for reading, or returns undefined if it no longer exists. */
async function openExisting(file: string): Promise<FileHandle | undefined> {
  try {
    return await open(file, constants.O_RDONLY | O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readPlaintext(handle: FileHandle, size: number, signal: AbortSignal) {
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size; ) {
    const length = Math.min(size - offset, BOUNDED_READ_CHUNK);
    const { bytesRead } = await handle.read(bytes, offset, length, offset);
    signal.throwIfAborted();
    if (bytesRead === 0) throw new Error("Artifact was truncated during read");
    offset += bytesRead;
  }
  // A successful read accounts for the entire file, including at an exact fit.
  const { bytesRead } = await handle.read(new Uint8Array(1), 0, 1, size);
  signal.throwIfAborted();
  if (bytesRead !== 0) throw new Error("Artifact grew during read");
  return bytes;
}

async function writeAll(handle: FileHandle, chunks: AsyncIterable<Uint8Array>) {
  for await (const chunk of chunks) {
    // A write may accept only part of a chunk; keep going until all of it lands.
    for (let offset = 0; offset < chunk.byteLength; ) {
      const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
      if (bytesWritten <= 0) throw new Error("Artifact write made no progress");
      offset += bytesWritten;
    }
  }
}

/**
 * Artifact bytes on local disk. With keys, files are sealed with the space's
 * current key in 64 KiB authenticated segments, unless the keys have
 * `encryptWrites` off; plaintext files stay readable either way.
 */
export class LocalArtifactStore implements ArtifactStore {
  constructor(
    private readonly root: string,
    private readonly keys?: ArtifactKeys,
  ) {}

  describe() {
    return {
      id: "local-artifacts",
      contractVersion: "1",
      adapterVersion: "0.2.0",
      capabilities: { stream: true },
    };
  }

  /** Resolves a file's key, refusing one from another space (a file copied across spaces). */
  private keyIn(spaceId: string) {
    return async (keyId: string) => {
      const key = await this.keys!.byId(keyId);
      if (key.spaceId !== spaceId)
        throw new ContentDecryptionError("Encrypted artifact belongs to another space");
      return key;
    };
  }

  private file(spaceId: string, id: string) {
    return path.join(this.root, "artifacts", spaceId, id);
  }

  put(artifact: ArtifactPut, context: AdapterContext) {
    return this.putStream({ ...artifact, bytes: once(artifact.bytes) }, context);
  }

  async putStream(artifact: ArtifactStreamPut, context: AdapterContext) {
    context.signal.throwIfAborted();
    const id = randomUUID();
    assertLocalArtifactLocation(context.spaceId, id);
    const dir = path.join(this.root, "artifacts", context.spaceId);
    await mkdir(dir, { recursive: true });
    const key = this.keys?.encryptWrites ? await this.keys.current(context.spaceId) : undefined;
    const target = path.join(dir, id);
    const handle = await open(target, CREATE_FLAGS, 0o600);
    let size = 0;
    const counted = async function* () {
      for await (const chunk of artifact.bytes) {
        context.signal.throwIfAborted();
        size += chunk.byteLength;
        yield chunk;
      }
    };
    let ok = false;
    try {
      await writeAll(handle, key ? sealArtifact(key, id, counted()) : counted());
      ok = true;
    } finally {
      await handle.close();
      if (!ok) await rm(target, { force: true });
    }
    return { id, hash: String(size) };
  }

  async *getStream(id: string, context: AdapterContext): AsyncGenerator<Uint8Array> {
    assertLocalArtifactLocation(context.spaceId, id);
    context.signal.throwIfAborted();
    const handle = await open(this.file(context.spaceId, id), constants.O_RDONLY | O_NOFOLLOW);
    try {
      const sealed = isSealedArtifact(await readHead(handle));
      context.signal.throwIfAborted();
      const stream = handle.createReadStream({
        start: 0,
        autoClose: false,
        highWaterMark: BOUNDED_READ_CHUNK,
        signal: context.signal,
      });
      if (!sealed) {
        for await (const chunk of stream) {
          context.signal.throwIfAborted();
          yield chunk as Uint8Array;
        }
        return;
      }
      if (!this.keys) throw new Error("Artifact is encrypted but no content keys are configured");
      for await (const part of openArtifact(this.keyIn(context.spaceId), id, stream)) {
        context.signal.throwIfAborted();
        yield part;
      }
    } finally {
      await handle.close();
    }
  }

  async get(id: string, context: AdapterContext) {
    assertLocalArtifactLocation(context.spaceId, id);
    const handle = await open(this.file(context.spaceId, id), constants.O_RDONLY | O_NOFOLLOW);
    try {
      if (!isSealedArtifact(await readHead(handle))) return new Uint8Array(await handle.readFile());
      if (!this.keys) throw new Error("Artifact is encrypted but no content keys are configured");
      const parts: Buffer[] = [];
      const stream = handle.createReadStream({ start: 0, autoClose: false });
      for await (const part of openArtifact(this.keyIn(context.spaceId), id, stream))
        parts.push(part);
      return new Uint8Array(Buffer.concat(parts));
    } finally {
      await handle.close();
    }
  }

  async getBounded(id: string, context: AdapterContext, maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
      throw new RangeError("Invalid artifact read limit");
    const { spaceId, signal } = context;
    assertLocalArtifactLocation(spaceId, id);
    signal.throwIfAborted();
    const handle = await open(
      this.file(spaceId, id),
      constants.O_RDONLY | O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const info = await handle.stat();
      signal.throwIfAborted();
      if (!info.isFile()) throw new Error("Artifact is not a regular file");
      const sealed = isSealedArtifact(await readHead(handle));
      signal.throwIfAborted();
      if (!sealed) {
        if (info.size > maxBytes) throw new Error("Artifact exceeds bounded read limit");
        return await readPlaintext(handle, info.size, signal);
      }
      if (!this.keys) throw new Error("Artifact is encrypted but no content keys are configured");
      const stream = handle.createReadStream({
        start: 0,
        autoClose: false,
        highWaterMark: BOUNDED_READ_CHUNK,
        signal,
      });
      return await readBoundedArtifact(
        openArtifact(this.keyIn(spaceId), id, stream),
        maxBytes,
        signal,
      );
    } finally {
      await handle.close();
    }
  }

  async remove(id: string, context: AdapterContext) {
    assertLocalArtifactLocation(context.spaceId, id);
    await rm(this.file(context.spaceId, id), { force: true });
  }

  /** False when the artifact directory is missing, for example when the volume is not mounted. */
  hasDirectory(): Promise<boolean> {
    return stat(path.join(this.root, "artifacts")).then(
      (info) => info.isDirectory(),
      () => false,
    );
  }

  /**
   * For `status`. Files removed while counting are skipped. `abandoned` counts
   * temporary files an interrupted rewrite left behind; they may hold plaintext.
   */
  async fileCounts(): Promise<{
    present: boolean;
    sealed: number;
    plaintext: number;
    abandoned: number;
  }> {
    const counts = { present: await this.hasDirectory(), sealed: 0, plaintext: 0, abandoned: 0 };
    for await (const file of this.entries()) {
      if (file.temporary) {
        counts.abandoned += 1;
        continue;
      }
      const handle = await openExisting(this.file(file.spaceId, file.id));
      if (!handle) continue;
      try {
        if (isSealedArtifact(await readHead(handle))) counts.sealed += 1;
        else counts.plaintext += 1;
      } finally {
        await handle.close();
      }
    }
    return counts;
  }

  /**
   * Deletes temporary files left by an interrupted rewrite (a crash skips the
   * cleanup in `rewriteFile`). Only files older than `olderThanMs` are removed,
   * so a rewrite still in progress elsewhere keeps its file.
   */
  async removeAbandoned(olderThanMs = 10 * 60_000): Promise<number> {
    let removed = 0;
    for await (const file of this.entries()) {
      if (!file.temporary) continue;
      const target = this.file(file.spaceId, file.id);
      const info = await stat(target).catch(() => undefined);
      if (!info || (olderThanMs > 0 && Date.now() - info.mtimeMs < olderThanMs)) continue;
      await rm(target, { force: true });
      removed += 1;
    }
    return removed;
  }

  /** Every stored file, for migrations. */
  async *files(): AsyncGenerator<{ spaceId: string; id: string }> {
    for await (const file of this.entries())
      if (!file.temporary) yield { spaceId: file.spaceId, id: file.id };
  }

  /** Directory listing; a space directory deleted while listing is skipped. */
  private async *entries(): AsyncGenerator<{ spaceId: string; id: string; temporary: boolean }> {
    const base = path.join(this.root, "artifacts");
    const spaces = await readdir(base, { withFileTypes: true }).catch(() => []);
    for (const space of spaces) {
      if (!space.isDirectory()) continue;
      const files = await readdir(path.join(base, space.name), { withFileTypes: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        },
      );
      for (const file of files)
        if (file.isFile())
          yield { spaceId: space.name, id: file.name, temporary: file.name.includes(".sealing-") };
    }
  }

  /**
   * Migration rewrite of one file: `encrypt` seals plaintext, `reencrypt` also
   * moves files off older key versions, `decrypt` restores plaintext for a
   * rollback. Writes beside the original, syncs, then renames over it, so an
   * interruption leaves the original intact.
   */
  async rewriteFile(
    spaceId: string,
    id: string,
    mode: "encrypt" | "reencrypt" | "decrypt",
  ): Promise<"rewritten" | "unchanged"> {
    if (!this.keys) throw new Error("Content keys are required to rewrite artifacts");
    const file = this.file(spaceId, id);
    // Removed since it was listed: a concurrent delete, not a failure.
    const source = await openExisting(file);
    if (!source) return "unchanged";
    const temp = `${file}.sealing-${randomUUID()}`;
    try {
      const head = await readHead(source);
      const sealed = isSealedArtifact(head);
      const key = mode === "decrypt" ? undefined : await this.keys.current(spaceId);
      if (
        mode === "decrypt"
          ? !sealed
          : sealed && (mode === "encrypt" || artifactKeyId(head) === key!.id)
      )
        return "unchanged";
      const stream = source.createReadStream({ start: 0, autoClose: false });
      const plaintext = sealed ? openArtifact(this.keyIn(spaceId), id, stream) : stream;
      const target = await open(temp, CREATE_FLAGS, 0o600);
      try {
        await writeAll(target, key ? sealArtifact(key, id, plaintext) : plaintext);
        await target.sync();
      } finally {
        await target.close();
      }
      // A file removed while it was being copied must stay removed. The open handle
      // still sees the original: no remaining links means it was deleted, so drop the
      // copy instead of renaming it back into place. Only the instant between this
      // check and the rename remains, and a file restored there is encrypted and has
      // no database row pointing at it.
      if ((await source.stat()).nlink === 0) return "unchanged";
      await rename(temp, file);
      return "rewritten";
    } finally {
      await source.close();
      await rm(temp, { force: true });
    }
  }
}

export class CapturingNotificationProvider implements NotificationProvider {
  readonly sent: NotificationMessage[] = [];

  describe() {
    return {
      id: "capturing",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { push: false, email: false },
    };
  }

  async send(message: NotificationMessage, _context: AdapterContext): Promise<void> {
    this.sent.push(message);
  }
}
