import type { Hash } from "node:crypto";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  PortableFile,
  StreamedPortableFile,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import { fileHandlePath } from "./file-handle-path.js";
import { isContained } from "./home.js";
import { PackedFiles } from "./packed-files.js";
import {
  isTaggedCacheDirectory,
  shouldSkipPortableWorkspaceFile,
  WORKSPACE_SAVE_LIMITS,
} from "./workspace-save-policy.js";
import { workspaceStaging, writeStagedChunk } from "./workspace-staging.js";

/**
 * A home as one byte stream, so a revision is a single stored object however many files it
 * holds. The format has only two entry kinds, directories and regular files, so links, devices
 * and other special files cannot be expressed, let alone restored:
 *
 *   magic "RKZH\x01"
 *   entry*: kind u8 (1 dir, 2 file) | path length u16 | UTF-8 path
 *           files add: mode u16 (permission bits) | size u64 | bytes
 *   end:    kind u8 0
 *
 * Paths are relative, use "/", and have no empty, "." or ".." segments (on Windows, "\\" also
 * separates, see isArchivePath). Unpacking checks all of
 * this again, plus duplicate entries, sizes and counts, because file names and contents are
 * written by bots.
 */

const MAGIC = Buffer.from("RKZH\x01", "latin1");
const END = 0;
const DIRECTORY = 1;
const FILE = 2;
export const READ_CHUNK = 1024 * 1024;
/** The most file bytes one incremental backup part holds. */
export const MAX_PART_BYTES = 8 * 1024 ** 2;
/** Files this large get parts of their own, so a computer can tell from a file alone if it changed. */
export const OWN_PARTS_FILE_BYTES = 2 * 1024 ** 2;
/** Placed before and after a file with its own parts. It has no bytes, so the archive is the same. */
export const PART_BOUNDARY = Buffer.alloc(0);

/** A stretch of a file that an earlier incremental save already stored as one part. */
export class StoredPart {
  constructor(
    readonly hash: string,
    readonly length: number,
  ) {}
}

export type ArchiveChunk = Buffer | StoredPart;

/** A large file, with stored parts named instead of sent. Read as a file, it downloads them. */
export class PartedBody implements AsyncIterable<Uint8Array> {
  constructor(
    readonly chunks: AsyncIterable<ArchiveChunk>,
    private readonly read: (part: StoredPart) => Promise<Uint8Array[]>,
  ) {}

  async *[Symbol.asyncIterator]() {
    for await (const chunk of this.chunks) {
      if (chunk instanceof StoredPart) yield* await this.read(chunk);
      else yield chunk;
    }
  }
}

const MAX_PATH_BYTES = 4096;
const MAX_SEGMENT_BYTES = 255;

export interface HomeArchiveLimits {
  /** Total file bytes in one home. */
  maxBytes: number;
  /** Files and directories in one home. */
  maxEntries: number;
}

/** Read bounds retain compatibility with homes saved before the save limit was lowered. */
export const DEFAULT_HOME_ARCHIVE_LIMITS: HomeArchiveLimits = {
  maxBytes: 100 * 1024 ** 3,
  maxEntries: 2_000_000,
};

export class HomeArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HomeArchiveError";
  }
}

/**
 * Streams the directory at `root` as an archive. Links are followed only when they resolve
 * inside the home (as local checkouts copy them); anything else that is not a directory or a
 * regular file is left out. A file that shrinks while it is read fails the whole archive.
 */
export async function* packHome(
  root: string,
  limits: HomeArchiveLimits = DEFAULT_HOME_ARCHIVE_LIMITS,
  /** What a save may hold; the read bounds above never raise it. */
  saveLimits: WorkspaceExportLimits = WORKSPACE_SAVE_LIMITS,
  onEntry?: (relative: string, fileBytes?: number) => void,
  reuse?: ReadonlySet<string>,
): AsyncGenerator<Buffer> {
  limits = {
    maxBytes: Math.min(limits.maxBytes, saveLimits.maxBytes),
    maxEntries: limits.maxEntries,
  };
  const resolvedRoot = await realpath(root);
  const counts = { bytes: 0, entries: 0, files: 0 };
  async function* entries() {
    yield MAGIC;
    yield* packDirectory(
      resolvedRoot,
      resolvedRoot,
      "",
      new Set([resolvedRoot]),
      counts,
      limits,
      saveLimits.maxFiles,
      onEntry,
      reuse,
    );
    yield Buffer.from([END]);
  }
  yield* batchEntries(entries());
}

export async function* packWorkspace(
  files: AsyncIterable<PortableFile | StreamedPortableFile>,
  limits: HomeArchiveLimits,
  save: WorkspaceExportLimits,
  onEntry: (name: string, size?: number) => void,
) {
  const seen = new Map<string, number>();
  const counts = { bytes: 0, entries: 0 };
  const bounds = { ...limits, maxBytes: Math.min(limits.maxBytes, save.maxBytes) };
  async function* entries() {
    yield MAGIC;
    let total = 0;
    for await (const file of files) {
      if (file instanceof PackedFiles) {
        // Their headers are in the stored bytes, so a restore depends on these checks.
        const add = (kind: number, name: string, size?: number) => {
          const slash = name.lastIndexOf("/");
          if (!isArchivePath(name) || seen.has(name))
            throw new HomeArchiveError("Invalid workspace entry");
          if (slash >= 0 && seen.get(name.slice(0, slash)) !== DIRECTORY)
            throw new HomeArchiveError("Conflicting workspace entries");
          countEntry(counts, size ?? 0, bounds);
          seen.set(name, kind);
          onEntry(name, size);
        };
        for (const directory of file.directories) {
          add(DIRECTORY, directory);
          yield entryHeader(DIRECTORY, directory);
        }
        for (const { path, size } of file.files) {
          if (++total > save.maxFiles) throw new WorkspaceTooLargeError("files");
          add(FILE, path, size);
        }
        if (file.chunk) {
          yield PART_BOUNDARY;
          yield file.chunk;
          yield PART_BOUNDARY;
        }
        continue;
      }
      const name = file.path;
      if (!isArchivePath(name) || seen.has(name))
        throw new HomeArchiveError("Invalid workspace entry");
      if (++total > save.maxFiles) throw new WorkspaceTooLargeError("files");
      for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) {
        const dir = name.slice(0, i);
        if (seen.get(dir) === DIRECTORY) continue;
        if (seen.has(dir)) throw new HomeArchiveError("Conflicting workspace entries");
        countEntry(counts, 0, bounds);
        seen.set(dir, DIRECTORY);
        onEntry(dir);
        yield entryHeader(DIRECTORY, dir);
      }
      const size = "body" in file ? file.size : file.content.byteLength;
      if (size === undefined || !Number.isSafeInteger(size) || size < 0)
        throw new HomeArchiveError("Invalid workspace file size");
      countEntry(counts, size, bounds);
      seen.set(name, FILE);
      onEntry(name, size);
      yield entryHeader(FILE, name);
      yield fileMeta(file.executable ? 0o700 : 0o600, size);
      const ownParts = size >= OWN_PARTS_FILE_BYTES;
      if (ownParts) yield PART_BOUNDARY;
      if ("body" in file && file.body instanceof PartedBody) {
        yield* file.body.chunks;
      } else if ("body" in file) {
        const reader = new ByteReader(file.body);
        try {
          for (let left = size; left > 0; left -= READ_CHUNK)
            yield await reader.read(Math.min(left, READ_CHUNK));
          if (!(await reader.atEnd()))
            throw new HomeArchiveError("Workspace file exceeds declared length");
        } finally {
          await reader.close();
        }
      } else {
        for (let i = 0; i < size; i += READ_CHUNK)
          yield Buffer.from(file.content.subarray(i, i + READ_CHUNK));
      }
      if (ownParts) yield PART_BOUNDARY;
    }
    yield Buffer.from([END]);
  }
  yield* batchEntries(entries());
}

function fileMeta(mode: number, size: number) {
  const meta = Buffer.alloc(10);
  meta.writeUInt16BE(mode & 0o777, 0);
  meta.writeBigUInt64BE(BigInt(size), 2);
  return meta;
}

async function* batchEntries<T extends ArchiveChunk>(parts: AsyncIterable<T | Buffer>) {
  let held: Buffer[] = [];
  let length = 0;
  for await (const part of parts) {
    // Keep a full file block independent of preceding headers and small edits.
    if (part instanceof StoredPart || part === PART_BOUNDARY || part.length === READ_CHUNK) {
      if (length) yield Buffer.concat(held);
      held = [];
      length = 0;
      yield part;
      continue;
    }
    held.push(part);
    length += part.length;
    if (length >= READ_CHUNK) {
      yield Buffer.concat(held);
      held = [];
      length = 0;
    }
  }
  if (length) yield Buffer.concat(held);
}

async function* packDirectory(
  root: string,
  directory: string,
  prefix: string,
  visited: Set<string>,
  counts: { bytes: number; entries: number; files: number },
  limits: HomeArchiveLimits,
  maxFiles: number,
  onEntry?: (relative: string, fileBytes?: number) => void,
  reuse?: ReadonlySet<string>,
): AsyncGenerator<Buffer> {
  const entries = await readdir(directory).catch(skipVanished([] as string[]));
  for (const name of entries.sort()) {
    const relative = prefix ? `${prefix}/${name}` : name;
    if (!isArchivePath(relative)) continue;
    const resolved = await realpath(path.join(directory, name)).catch(skipVanished(undefined));
    if (!resolved || !isContained(root, resolved) || resolved === root) continue;
    const info = await lstat(resolved).catch(skipVanished(undefined));
    if (!info || shouldSkipPortableWorkspaceFile(relative, info.isDirectory())) continue;
    if (info.isDirectory()) {
      if (visited.has(resolved) || (await isTaggedCacheDirectory(resolved))) continue;
      countEntry(counts, 0, limits);
      onEntry?.(relative);
      yield entryHeader(DIRECTORY, relative);
      visited.add(resolved);
      try {
        yield* packDirectory(
          root,
          resolved,
          relative,
          visited,
          counts,
          limits,
          maxFiles,
          onEntry,
          reuse,
        );
      } finally {
        visited.delete(resolved);
      }
    } else if (info.isFile()) {
      if (++counts.files > maxFiles) throw new WorkspaceTooLargeError("files");
      const handle = await openContained(root, resolved);
      if (!handle) continue;
      try {
        const opened = await handle.stat();
        countEntry(counts, opened.size, limits);
        onEntry?.(relative, opened.size);
        const header = entryHeader(FILE, relative);
        const meta = fileMeta(opened.mode, opened.size);
        // Restore-only wire extension. Stored archives never contain references.
        if (reuse?.size && opened.size) {
          const hash = createHash("sha256").update(relative).update("\0");
          for await (const part of readExactly(handle, opened.size)) hash.update(part);
          const digest = hash.digest();
          if (reuse.has(digest.toString("hex"))) {
            header[0] = 3;
            yield Buffer.concat([header, meta, digest]);
            continue;
          }
        }
        yield Buffer.concat([header, meta]);
        yield* readExactly(handle, opened.size);
      } finally {
        await handle.close();
      }
    }
  }
}

/**
 * Entries removed, or replaced by a link or socket, between listing and opening are left out,
 * as are dangling links. Any other error (permissions, out of file handles, I/O) fails the save
 * rather than storing a home with files silently missing.
 */
function skipVanished<T>(fallback: T) {
  return (error: NodeJS.ErrnoException): T => {
    if (["ENOENT", "ENOTDIR", "ELOOP", "ENXIO"].includes(error.code ?? "")) return fallback;
    throw error;
  };
}

/** Opens a regular file and checks the opened object, not the name, is inside the home. */
export async function openContained(root: string, file: string): Promise<FileHandle | undefined> {
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch(skipVanished(undefined));
  if (!handle) return undefined;
  try {
    if (!(await handle.stat()).isFile() || !isContained(root, await fileHandlePath(handle.fd))) {
      await handle.close();
      return undefined;
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function* readExactly(handle: FileHandle, size: number): AsyncGenerator<Buffer> {
  let remaining = size;
  let position = 0;
  while (remaining > 0) {
    const buffer = Buffer.alloc(Math.min(READ_CHUNK, remaining));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) throw new HomeArchiveError("A home file shrank while it was saved");
    position += bytesRead;
    remaining -= bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

function entryHeader(kind: number, relative: string) {
  const name = Buffer.from(relative, "utf8");
  const header = Buffer.alloc(3);
  header.writeUInt8(kind, 0);
  header.writeUInt16BE(name.length, 1);
  return Buffer.concat([header, name]);
}

function countEntry(
  counts: { bytes: number; entries: number },
  bytes: number,
  limits: HomeArchiveLimits,
) {
  counts.entries += 1;
  counts.bytes += bytes;
  if (counts.entries > limits.maxEntries) throw new WorkspaceTooLargeError("files");
  if (counts.bytes > limits.maxBytes) throw new WorkspaceTooLargeError("bytes");
}

/**
 * A relative path made only of ordinary segments. Windows also separates on "\\" and drops
 * trailing dots and spaces from a name, so there a segment made only of those reads as "." or
 * "..". `windows` is a parameter so both rules are testable on any host.
 */
export function isArchivePath(relative: string, windows = path.sep === "\\") {
  const bytes = Buffer.byteLength(relative, "utf8");
  if (bytes === 0 || bytes > MAX_PATH_BYTES || relative.includes("\0")) return false;
  return relative
    .split(windows ? /[/\\]/ : "/")
    .every(
      (segment) =>
        segment !== "" &&
        segment !== "." &&
        segment !== ".." &&
        !(windows && /^[. ]+$/.test(segment)) &&
        Buffer.byteLength(segment, "utf8") <= MAX_SEGMENT_BYTES,
    );
}

/**
 * Writes an archive into `dest`, an empty directory the caller just created. Only directories
 * and regular files are created, files never replace anything (O_EXCL), and nothing is written
 * through a link because the archive cannot create one. Throws on any malformed entry.
 */
export async function unpackHome(
  source: AsyncIterable<Uint8Array>,
  dest: string,
  limits: HomeArchiveLimits = DEFAULT_HOME_ARCHIVE_LIMITS,
  signal?: AbortSignal,
  peers?: () => Promise<number>,
): Promise<void> {
  const disk = await workspaceStaging(dest, undefined, peers);
  const reserve = async (bytes?: number) => {
    if (!(await disk.fits(bytes)))
      throw new HomeArchiveError("Insufficient disk space to restore home");
  };
  const createdDirs = new Set([dest]);
  const ensureDir = async (dir: string) => {
    if (createdDirs.has(dir)) return;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    createdDirs.add(dir);
  };
  await readHomeArchive(
    source,
    limits,
    {
      directory: async (relative) => {
        if (shouldSkipPortableWorkspaceFile(relative, true)) return;
        await reserve();
        await ensureDir(path.join(dest, relative));
      },
      file: async (relative, mode, body) => {
        if (shouldSkipPortableWorkspaceFile(relative)) {
          for await (const _chunk of body);
          return;
        }
        await reserve();
        const target = path.join(dest, relative);
        await ensureDir(path.dirname(target));
        const handle = await open(
          target,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
          0o600,
        );
        try {
          for await (const chunk of body) {
            await writeStagedChunk(handle, chunk, reserve);
          }
          await handle.chmod(mode | 0o600);
        } finally {
          await handle.close();
        }
      },
    },
    signal,
  );
}

/** Reads and checks a whole archive without writing anything, to verify an upload. */
export async function checkHomeArchive(
  source: AsyncIterable<Uint8Array>,
  limits: HomeArchiveLimits = DEFAULT_HOME_ARCHIVE_LIMITS,
  onEntry?: (relative: string) => void,
): Promise<{ entries: number; bytes: number }> {
  return readHomeArchive(source, limits, {
    directory: async (relative) => onEntry?.(relative),
    file: async (relative, _mode, body) => {
      onEntry?.(relative);
      for await (const _chunk of body);
    },
  });
}

export async function readHomeArchive(
  source: AsyncIterable<Uint8Array>,
  limits: HomeArchiveLimits,
  sink: {
    directory(relative: string): Promise<void>;
    file(relative: string, mode: number, body: AsyncIterable<Buffer>): Promise<void>;
  },
  signal?: AbortSignal,
): Promise<{ entries: number; bytes: number }> {
  const reader = new ByteReader(source, signal);
  try {
    if (!(await reader.read(MAGIC.length)).equals(MAGIC))
      throw new HomeArchiveError("Not a home archive");
    const counts = { bytes: 0, entries: 0 };
    const seen = new Set<string>();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (;;) {
      const kind = (await reader.read(1))[0];
      if (kind === END) break;
      if (kind !== DIRECTORY && kind !== FILE)
        throw new HomeArchiveError("Home archive has an unsupported entry");
      const length = (await reader.read(2)).readUInt16BE(0);
      const encodedPath = await reader.read(length);
      let relative: string;
      try {
        relative = decoder.decode(encodedPath);
      } catch {
        throw new HomeArchiveError("Home archive has a path that is not UTF-8");
      }
      if (!isArchivePath(relative)) throw new HomeArchiveError("Home archive path is not allowed");
      if (seen.has(relative)) throw new HomeArchiveError("Home archive repeats an entry");
      seen.add(relative);
      if (kind === DIRECTORY) {
        countEntry(counts, 0, limits);
        await sink.directory(relative);
        continue;
      }
      const meta = await reader.read(10);
      const size = meta.readBigUInt64BE(2);
      if (size > BigInt(limits.maxBytes)) throw new WorkspaceTooLargeError("bytes");
      countEntry(counts, Number(size), limits);
      await sink.file(relative, meta.readUInt16BE(0) & 0o777, reader.stream(Number(size)));
    }
    if (!(await reader.atEnd())) throw new HomeArchiveError("Home archive has trailing data");
    return counts;
  } finally {
    await reader.close();
  }
}

/** Exact-length reads over a chunked stream, without holding more than one chunk. */
export class ByteReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private pending = Buffer.alloc(0);

  constructor(
    source: AsyncIterable<Uint8Array>,
    private readonly signal?: AbortSignal,
  ) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async close() {
    await this.iterator.return?.();
  }

  private async fill(): Promise<boolean> {
    this.signal?.throwIfAborted();
    while (this.pending.length === 0) {
      const next = await this.iterator.next();
      this.signal?.throwIfAborted();
      if (next.done) return false;
      this.pending = Buffer.from(next.value);
    }
    return true;
  }

  /** Compare without collecting a second copy. Only a fully consumed stream
   * can match, including the authenticated end of the stored object. */
  async matches(bytes: Buffer) {
    let offset = 0;
    while (offset < bytes.length) {
      if (!(await this.fill())) return false;
      const take = Math.min(bytes.length - offset, this.pending.length);
      if (!this.pending.subarray(0, take).equals(bytes.subarray(offset, offset + take)))
        return false;
      this.pending = this.pending.subarray(take);
      offset += take;
    }
    return true;
  }

  async read(length: number): Promise<Buffer> {
    this.signal?.throwIfAborted();
    if (length === 0) return Buffer.alloc(0);
    if (this.pending.length >= length) {
      const part = this.pending.subarray(0, length);
      this.pending = this.pending.subarray(length);
      return part;
    }
    const parts: Buffer[] = [];
    for await (const part of this.stream(length)) parts.push(part);
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }

  async *stream(length: number): AsyncGenerator<Buffer> {
    let remaining = length;
    while (remaining > 0) {
      if (!(await this.fill())) throw new HomeArchiveError("Home archive is truncated");
      const take = Math.min(remaining, this.pending.length);
      const part = this.pending.subarray(0, take);
      this.pending = this.pending.subarray(take);
      remaining -= take;
      yield part;
    }
  }

  async *rest() {
    while (await this.fill()) {
      yield this.pending;
      this.pending = Buffer.alloc(0);
    }
  }

  async atEnd(): Promise<boolean> {
    return !(await this.fill());
  }
}

/** Stored parts are left out, so the digest of an archive that has any describes nothing. */
export async function* hashHomeArchive<T extends Uint8Array | StoredPart>(
  source: AsyncIterable<T>,
  hash: Hash,
  signal?: AbortSignal,
): AsyncGenerator<T> {
  for await (const chunk of source) {
    signal?.throwIfAborted();
    if (!(chunk instanceof StoredPart)) hash.update(chunk);
    yield chunk;
  }
}
