import type { StreamedPortableFile } from "@rakazo/adapter-kit";
import { shellQuote } from "../../../computers/screens/computer-support.js";
import type { StoredFileExport } from "../../../computers/stored-file-export.js";
import type { ArchiveChunk } from "../../../storage/home-archive.js";
import {
  ByteReader,
  MAX_PART_BYTES,
  OWN_PARTS_FILE_BYTES,
  PartedBody,
  READ_CHUNK,
} from "../../../storage/home-archive.js";
import type { BoatCommandResult } from "./boat-command-result.js";
import { exportFailure } from "./boat-command-result.js";
import { decodeGuestPath } from "./boat-direct-export.js";
import { memoryArchive, PACKED, USE_MEMORY } from "./boat-export-parts.js";

/** Bounds the list of large files: a path and a size for each. */
export const MAX_LARGE_LIST_BYTES = 64 * 1024 ** 2;
export const knownPartsPath = (archive: string) => `${archive}.known`;
export const largeListPath = (archive: string) => `${archive}.large`;
export const bundlePath = (archive: string, memory: boolean) =>
  `${memory ? archive.replace(/^\/tmp\//, "/dev/shm/") : archive}.bundle`;

/** Small enough that an interrupted save loses little, large enough to need few requests. */
export const BUNDLE_BYTES = 512 * 1024 ** 2;
/** Stays below what one in-memory transfer may hold. */
export const MEMORY_BUNDLE_BYTES = 24 * 1024 ** 2;
export const MIN_DISK_BUNDLE_BYTES = 16 * 1024 ** 2;

/**
 * Moves large files out of the inventory into a list of their own, so both kinds can be sent part
 * by part. A fixed order keeps the parts small files share the same between saves. Any failure
 * leaves the whole inventory, which copies everything.
 */
export function separateLargeFiles(archive: string, cleanup: string) {
  const large = shellQuote(largeListPath(archive));
  return [
    `if python3 -I -c ${shellQuote(separate)} "$archive" ${large} ${OWN_PARTS_FILE_BYTES} 2>/dev/null; then`,
    `  mv -f -- "$archive.list.delta" "$archive.list" && mv -f -- "$archive.sizes.delta" "$archive.sizes" || { ${cleanup}; exit 2; }`,
    `  echo "RKZPACKED $bytes END"; exit ${PACKED}`,
    "else",
    '  rm -f -- "$archive.list.delta" "$archive.sizes.delta"',
    "fi",
  ];
}

const separate = String.raw`
import base64, json, sys
archive, large_path, large = sys.argv[1], sys.argv[2], int(sys.argv[3])
small, later = [], []
with open(archive+'.list', 'rb') as src, open(archive+'.sizes', 'rb') as sizes:
    tail = b''
    for chunk in iter(lambda: src.read(65536), b''):
        names = (tail + chunk).split(b'\0')
        tail = names.pop()
        for name in names:
            size = next(sizes)
            (later if int(size) >= large else small).append((name, size))
    if tail or sizes.read(1):
        sys.exit(1)
with open(archive+'.list.delta', 'xb') as out, open(archive+'.sizes.delta', 'xb') as kept:
    for name, size in sorted(small):
        out.write(name + b'\0')
        kept.write(size)
with open(large_path, 'w') as out:
    for name, size in sorted(later):
        out.write(json.dumps([base64.b64encode(name[2:]).decode(), int(size)]) + '\n')
    out.write('END\n')
`;

/** Where the next bundle continues; a negative size means the file's own frame is still to come. */
export type Position = { index: number; part: number; size: number };

/**
 * Writes frames until the bundle is full. Each part is either named, when the worker already
 * stores it, or sent. The computer hashes the bytes it has now, so a change is never missed and
 * content it no longer has cannot be claimed.
 */
export function bundleCommand(
  archive: string,
  workspace: string,
  position: Position,
  options: { memory: boolean; sentParts: boolean; maxBytes?: number; listed?: string },
) {
  const {
    memory,
    sentParts,
    maxBytes = memory ? MEMORY_BUNDLE_BYTES : BUNDLE_BYTES,
    listed = archive,
  } = options;
  const args = [
    shellQuote(largeListPath(listed)),
    sentParts ? shellQuote(knownPartsPath(archive)) : "''",
    shellQuote(bundlePath(archive, memory)),
    position.index,
    position.part,
    position.size,
    maxBytes,
    memory ? 0 : MIN_DISK_BUNDLE_BYTES,
    MAX_PART_BYTES,
    shellQuote(`${listed}.pin`),
  ];
  return `cd ${shellQuote(workspace)} || exit 2\npython3 -I -c ${shellQuote(bundle)} ${args.join(" ")}`;
}

export const FRAME_BYTES = 17;

export function readFrame(header: Buffer) {
  return {
    kind: String.fromCharCode(header[0]!),
    index: header.readUInt32BE(1),
    part: header.readUInt32BE(5),
    size: Number(header.readBigUInt64BE(9)),
  };
}

/** What both bundle scripts share. */
export const bundleBasics = String.raw`
import base64, errno, hashlib, json, os, stat, struct, sys, time
frame = struct.Struct('>cIIQ')
def known_parts(known_path):
    known = set()
    if known_path:
        with open(known_path, 'rb') as src:
            known.update(iter(lambda: src.read(32), b''))
    return known
def is_known(digest, known):
    return hashlib.sha256(digest.encode()).digest() in known
def room_for(target):
    # The last bundle has been read, so its space counts too.
    open(target, 'wb').close()
    room = os.statvfs(os.path.dirname(target))
    return room.f_bavail * room.f_frsize * 3 // 4
def finish(attempt):
    try:
        status = attempt()
    except OSError as error:
        # Never the path, only the reason.
        sys.stderr.write('bundle: %s\n' % error.strerror)
        status = 3 if error.errno == errno.EACCES else 1
    sys.exit(status)
`;

const bundle = String.raw`${bundleBasics}
large, known_path, target = sys.argv[1:4]
index, part, size, most, least, step = map(int, sys.argv[4:10])
pin = sys.argv[10]
# A file can be replaced between bundles. A hard link keeps the one being copied, so its parts all
# come from the same file, and its identity catches a replacement where linking is not allowed.
def identity(found):
    return '%d %d' % (found.st_dev, found.st_ino)
def started():
    with open(pin + '.id') as src:
        return src.read()
def release():
    try:
        os.unlink(pin)
    except FileNotFoundError:
        pass
def hold(name, found):
    release()
    with open(pin + '.id', 'w') as out:
        out.write(identity(found))
    try:
        os.link(name, pin)
    except OSError:
        pass
def attempt():
    global index, part, size
    known = known_parts(known_path)
    room = room_for(target)
    if room < least:
        return ${USE_MEMORY}
    room = min(room, most)
    with open(large) as src:
        names = [json.loads(line)[0] for line in src if line != 'END\n']
    began, sent = time.monotonic(), False
    with open(target, 'wb') as out:
        while index < len(names):
            name = b'./' + base64.b64decode(names[index])
            held = size >= 0 and os.path.lexists(pin)
            try:
                fd = os.open(pin if held else name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            except OSError as error:
                if error.errno not in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.ENXIO):
                    raise
                fd = os.open(os.devnull, os.O_RDONLY)
            with open(fd, 'rb') as src:
                found = os.fstat(fd)
                if size >= 0 and identity(found) != started():
                    raise OSError(errno.ESTALE, 'A file was replaced while it was copied')
                if size < 0:
                    if not stat.S_ISREG(found.st_mode):
                        out.write(frame.pack(b'G', index, 0, 0))
                        index += 1
                        continue
                    size = found.st_size
                    out.write(frame.pack(b'F', index, int(bool(found.st_mode & 0o111)), size))
                if stat.S_ISREG(found.st_mode):
                    src.seek(part * step)
                while part * step < size:
                    length = min(step, size - part * step)
                    # Like tar, keep a file that shrinks while it is read.
                    data = src.read(length).ljust(length, b'\0')
                    digest = hashlib.sha256(data).hexdigest()
                    if is_known(digest, known):
                        out.write(frame.pack(b'K', index, part, length) + bytes.fromhex(digest))
                    elif sent and (out.tell() + length > room or time.monotonic() - began > 30):
                        out.write(frame.pack(b'M', index, part, size))
                        if not held:
                            hold(name, found)
                        return 0
                    else:
                        out.write(frame.pack(b'N', index, part, length))
                        out.write(data)
                        sent = True
                    part += 1
            if held:
                release()
            index, part, size = index + 1, 0, -1
        out.write(frame.pack(b'E', index, 0, 0))
    return 0
finish(attempt)
`;

/** Runs each bundle command and opens its result, moving to shared memory once the disk is tight. */
export function openBundles<At>(
  archive: string,
  command: (at: At, memory: boolean) => string,
  run: (command: string, background?: boolean) => Promise<BoatCommandResult>,
  download: (bundle: string) => Promise<AsyncIterable<Uint8Array>>,
  initialMemory = false,
) {
  let memory = initialMemory;
  return async (at: At) => {
    const prepare = () => run(command(at, memory), !memory);
    let result = await prepare();
    const diskFull = !result.timedOut && /No space left on device/i.test(result.stderr);
    if ((result.exitCode === USE_MEMORY || diskFull) && !result.timedOut && !memory) {
      if (diskFull) await run(`rm -f -- ${shellQuote(bundlePath(archive, false))}`, false);
      memory = true;
      result = await prepare();
    }
    if (result.exitCode !== 0 || result.timedOut) throw exportFailure(result);
    const bundle = bundlePath(archive, memory);
    return memory
      ? (await memoryArchive(bundle, (command) => run(command, false))).body!
      : download(bundle);
  };
}

/** The names on the list, in its order. */
export function parseLargeList(list: Uint8Array) {
  const lines = Buffer.from(list).toString("utf8").split("\n").filter(Boolean);
  if (lines.pop() !== "END") throw new Error("Incomplete list of large files");
  return lines.map((line) => {
    const entry: unknown = JSON.parse(line);
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Number.isSafeInteger(entry[1]))
      throw new Error("Invalid list of large files");
    // The computer opens the file itself, so a name that is not UTF-8 can be replaced here.
    return decodeGuestPath(entry[0], false).path;
  });
}

/**
 * The listed files, each read as its bundles arrive. `open` runs the command for a position and
 * downloads the bundle. Everything a computer reports is checked against where the reader is.
 */
export async function* readLargeFiles(
  paths: readonly string[],
  stored: Pick<StoredFileExport, "part" | "read">,
  open: (position: Position) => Promise<AsyncIterable<Uint8Array>>,
): AsyncGenerator<StreamedPortableFile> {
  const invalid = () => new Error("Invalid bundle of large files");
  let reader: ByteReader | undefined;
  const next = async (at: Position) => {
    for (;;) {
      reader ??= new ByteReader(await open(at));
      const frame = readFrame(await reader.read(FRAME_BYTES));
      if (frame.index !== at.index || !Number.isSafeInteger(frame.size)) throw invalid();
      if (frame.kind !== "M" && frame.kind !== "E") return { ...frame, reader };
      if (!(await reader.atEnd())) throw invalid();
      reader = undefined;
      if (frame.kind === "E") return;
      if (at.size < 0 || frame.part !== at.part || frame.size !== at.size) throw invalid();
    }
  };
  async function* chunks(index: number, size: number): AsyncGenerator<ArchiveChunk> {
    for (let part = 0; part * MAX_PART_BYTES < size; part++) {
      const length = Math.min(MAX_PART_BYTES, size - part * MAX_PART_BYTES);
      const frame = await next({ index, part, size });
      if (!frame || frame.part !== part || frame.size !== length) throw invalid();
      if (frame.kind === "K") {
        yield stored.part((await frame.reader.read(32)).toString("hex"), length);
      } else if (frame.kind === "N") {
        for (let left = length; left > 0; left -= READ_CHUNK)
          yield await frame.reader.read(Math.min(left, READ_CHUNK));
      } else throw invalid();
    }
  }
  try {
    for (let index = 0; index < paths.length; index++) {
      const frame = await next({ index, part: 0, size: -1 });
      if (frame?.kind === "G") continue;
      if (frame?.kind !== "F") throw invalid();
      const { size } = frame;
      const content = chunks(index, size);
      const body = new PartedBody(content, (part) => stored.read(part));
      yield { path: paths[index]!, size, executable: frame.part === 1, body };
      // A file the save leaves out still has to be read past.
      for await (const _ of content);
    }
    if (await next({ index: paths.length, part: 0, size: -1 })) throw invalid();
  } finally {
    await reader?.close();
  }
}
