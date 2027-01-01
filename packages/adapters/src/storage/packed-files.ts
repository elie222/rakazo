import type { ArchiveChunk } from "./home-archive.js";

const FILE = 2;
const HEADER_BYTES = 13;

/** The bot folder or browser profile a path is in, by which a deleted bot's files are left out. */
export const teamFolder = (path: string) =>
  /^(?:bots|\.browser-profiles)\/[^/]+/.exec(path)?.[0] ?? "";

/**
 * Small files a computer already put in the archive's own format, so it can tell from one hash
 * that a backup holds them all. The folders they need come first, in a group with no files.
 */
export class PackedFiles {
  readonly path = "";

  constructor(
    readonly directories: readonly string[],
    readonly files: readonly { path: string; size: number }[] = [],
    readonly chunk?: ArchiveChunk,
  ) {}

  get size() {
    return this.files.reduce((total, file) => total + file.size, 0);
  }

  /** Only a streamed save asks for packed files, and it stores them as they are. */
  get body(): AsyncIterable<Uint8Array> {
    throw new Error("Packed files cannot be read as one file");
  }

  /** Without these folders. All files here share one, or are in none a deletion can name. */
  without(excluded: ReadonlySet<string> | undefined) {
    if (!excluded?.size) return this;
    if (this.files.some((file) => excluded.has(teamFolder(file.path)))) return undefined;
    const directories = this.directories.filter((path) => !excluded.has(teamFolder(path)));
    return new PackedFiles(directories, this.files, this.chunk);
  }
}

/**
 * Lists the file entries in `packed`, which has each file's bytes only when `contents` is set, and
 * the bytes they take up in an archive.
 */
export function readPackedEntries(packed: Buffer, contents: boolean) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const files: { path: string; size: number }[] = [];
  let at = 0;
  let bytes = 0;
  while (at < packed.length) {
    const end = at + 3 + packed.readUInt16BE(at + 1);
    const mode = packed.readUInt16BE(end);
    const size = Number(packed.readBigUInt64BE(end + 2));
    if (packed[at] !== FILE || (mode !== 0o700 && mode !== 0o600) || !Number.isSafeInteger(size))
      throw new Error("Invalid packed file");
    files.push({ path: decoder.decode(packed.subarray(at + 3, end)), size });
    bytes += end - at - 3 + HEADER_BYTES + size;
    at = end + 10 + (contents ? size : 0);
  }
  if (at !== packed.length) throw new Error("Invalid packed file");
  return { files, bytes };
}
