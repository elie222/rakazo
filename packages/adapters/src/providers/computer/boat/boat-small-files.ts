import { shellQuote } from "../../../computers/screens/computer-support.js";
import type { StoredFileExport } from "../../../computers/stored-file-export.js";
import { ByteReader, MAX_PART_BYTES, OWN_PARTS_FILE_BYTES } from "../../../storage/home-archive.js";
import { PackedFiles, readPackedEntries, teamFolder } from "../../../storage/packed-files.js";
import type { BoatCommandResult } from "./boat-command-result.js";
import { memoryArchive, USE_MEMORY } from "./boat-export-parts.js";
import type { Position } from "./boat-large-files.js";
import {
  BUNDLE_BYTES,
  bundleBasics,
  bundleCommand,
  bundlePath,
  FRAME_BYTES,
  knownPartsPath,
  largeListPath,
  MEMORY_BUNDLE_BYTES,
  MIN_DISK_BUNDLE_BYTES,
  openBundles,
  parseLargeList,
  readFrame,
  readLargeFiles,
} from "./boat-large-files.js";

/** How much a pack holds on average. An edit to one small file sends its whole pack. */
const PACK_BYTES = 4 * 1024 ** 2;
const MAX_DIRECTORY_LIST_BYTES = 128 * 1024 ** 2;

/**
 * Writes the listed small files from `index` on, as packs in the archive's own format, until the
 * bundle is full. A pack the worker already stores is named, with its file names, not sent.
 */
export function packCommand(
  archive: string,
  /** Where the inventory is: beside the archive, or in shared memory. */
  listed: string,
  workspace: string,
  index: number,
  options: { memory: boolean; sentParts: boolean; maxBytes?: number },
) {
  const { memory, sentParts, maxBytes = memory ? MEMORY_BUNDLE_BYTES : BUNDLE_BYTES } = options;
  const args = [
    shellQuote(`${listed}.list`),
    sentParts ? shellQuote(knownPartsPath(archive)) : "''",
    shellQuote(bundlePath(archive, memory)),
    shellQuote(largeListPath(listed)),
    index,
    maxBytes,
    memory ? 0 : MIN_DISK_BUNDLE_BYTES,
    MAX_PART_BYTES,
    OWN_PARTS_FILE_BYTES,
    PACK_BYTES,
  ];
  return `cd ${shellQuote(workspace)} || exit 2\npython3 -I -c ${shellQuote(pack)} ${args.join(" ")}`;
}

const pack = String.raw`${bundleBasics}
listing, known_path, target, large = sys.argv[1:5]
start, most, least, limit, big, average = map(int, sys.argv[5:11])
with open(listing, 'rb') as src:
    names = src.read().split(b'\0')[:-1]
# The same path every other export gives a file, whatever its size.
def shown(name):
    name = name[2:].decode('utf8', 'replace').encode().replace(b'\\', b'/')
    return b'/'.join(part for part in name.split(b'/') if part not in (b'', b'.'))
def folders():
    seen = {}
    for name in names:
        name = shown(name)
        at = name.find(b'/')
        while at >= 0:
            seen.setdefault(name[:at])
            at = name.find(b'/', at + 1)
    return b''.join(name + b'\0' for name in seen)
def load(name):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as error:
        if error.errno not in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.ENXIO):
            raise
        return None
    with open(fd, 'rb') as src:
        found = os.fstat(fd)
        if not stat.S_ISREG(found.st_mode):
            return None
        return bool(found.st_mode & 0o111), src.read(big)
def add_large(grown):
    if not grown:
        return
    with open(large, 'r+b') as out:
        out.seek(0, os.SEEK_END)
        end = out.tell()
        payload = b''.join(
            json.dumps([base64.b64encode(name[2:]).decode(), big]).encode() + b'\n'
            for name in grown
        ) + b'END\n'
        try:
            out.seek(end - 4)
            out.write(payload)
            out.flush()
        except OSError:
            out.truncate(end)
            out.seek(end - 4)
            out.write(b'END\n')
            raise
def attempt():
    global start
    known = known_parts(known_path)
    room = room_for(target)
    if room < least:
        return ${USE_MEMORY}
    room = min(room, most)
    began, first, sent, more = time.monotonic(), start, False, False
    heads, body, folder, grown, recorded = bytearray(), bytearray(), None, [], []
    with open(target, 'wb') as out:
        def flush(end):
            nonlocal sent, grown, more
            global start
            digest = hashlib.sha256(body).hexdigest()
            named = is_known(digest, known)
            full = start > first and out.tell() + len(heads if named else body) > room
            if full or (sent and not named and time.monotonic() - began > 30):
                out.write(frame.pack(b'M', start, 0, 0))
                more = True
                return False
            if named:
                out.write(frame.pack(b'K', start, end, len(body)) + bytes.fromhex(digest))
                out.write(struct.pack('>I', len(heads)) + heads)
            else:
                out.write(frame.pack(b'N', start, end, len(body)))
                out.write(body)
                sent = True
            # Only now, since the next bundle reads an unfinished pack again.
            recorded.extend(grown)
            grown, start = [], end
            heads.clear()
            body.clear()
            return True
        if start == 0:
            found = folders()
            out.write(frame.pack(b'D', 0, 0, len(found)) + found)
        for index in range(start, len(names)):
            item = load(names[index])
            if item is None:
                continue
            executable, data = item
            if len(data) >= big:
                grown.append(names[index])
                continue
            name = shown(names[index])
            head = struct.pack('>BH', 2, len(name)) + name
            head += struct.pack('>HQ', 0o700 if executable else 0o600, len(data))
            # A deleted bot's folder is left out whole, so no pack may reach into another.
            top = name.split(b'/')[:2]
            top = top if top[0] in (b'bots', b'.browser-profiles') else None
            size = len(head) + len(data)
            if body and (top != folder or len(body) + size > limit) and not flush(index):
                break
            folder = top
            heads.extend(head)
            body.extend(head)
            body.extend(data)
            # The name decides where a pack ends, so a new file only changes the packs around it.
            draw = int.from_bytes(hashlib.sha256(name).digest()[:8], 'big')
            if draw * average < size << 64 and not flush(index + 1):
                break
        if not more and (not body or flush(len(names))):
            recorded.extend(grown)
            out.write(frame.pack(b'E', start, 0, 0))
    add_large(recorded)
    return 0
finish(attempt)
`;

/** The folders of all small files, then the files in packs. `open` runs the command for an index. */
export async function* readSmallFiles(
  stored: Pick<StoredFileExport, "part">,
  open: (index: number) => Promise<AsyncIterable<Uint8Array>>,
): AsyncGenerator<PackedFiles> {
  const invalid = () => new Error("Invalid bundle of small files");
  let listed = false;
  for (let index = 0; ; ) {
    const reader = new ByteReader(await open(index));
    try {
      for (const from = index; ; ) {
        const { kind, ...frame } = readFrame(await reader.read(FRAME_BYTES));
        if (frame.index !== index) throw invalid();
        if (kind === "M" || kind === "E") {
          if (!listed || !(await reader.atEnd())) throw invalid();
          if (kind === "E") return;
          if (index === from) throw invalid();
          break;
        }
        if (kind === "D") {
          if (listed || frame.size > MAX_DIRECTORY_LIST_BYTES) throw invalid();
          listed = true;
          const names = (await reader.read(frame.size)).toString("utf8").split("\0");
          if (names.pop() !== "") throw invalid();
          yield new PackedFiles(names);
          continue;
        }
        const { size } = frame;
        if (!listed || frame.part <= index || !size || size > MAX_PART_BYTES) throw invalid();
        const named = kind === "K";
        if (!named && kind !== "N") throw invalid();
        const hash = named ? (await reader.read(32)).toString("hex") : "";
        const length = named ? (await reader.read(4)).readUInt32BE(0) : size;
        if (length > size) throw invalid();
        const packed = await reader.read(length);
        const { files, bytes } = readPackedEntries(packed, !named);
        const folder = teamFolder(files[0]?.path ?? "");
        if (bytes !== size || files.some((file) => teamFolder(file.path) !== folder))
          throw invalid();
        yield new PackedFiles([], files, named ? stored.part(hash, size) : packed);
        index = frame.part;
      }
    } finally {
      await reader.close();
    }
  }
}

/** Every file of a workspace whose inventory the computer separated into small and large ones. */
export async function* readPackedWorkspace(
  stored: StoredFileExport,
  guest: {
    archive: string;
    listed: string;
    workspace: string;
    sentParts: boolean;
    run: (command: string, background?: boolean) => Promise<BoatCommandResult>;
    download: (bundle: string) => Promise<AsyncIterable<Uint8Array>>;
    readList: (list: string) => Promise<Uint8Array>;
  },
) {
  const { archive, listed, workspace, sentParts, run, download } = guest;
  const inMemory = listed.startsWith("/dev/shm/");
  const small = (index: number, memory: boolean) =>
    packCommand(archive, listed, workspace, index, { memory, sentParts });
  yield* readSmallFiles(stored, openBundles(archive, small, run, download, inMemory));
  // Read now, since a small file that grew has joined the list.
  const listPath = largeListPath(listed);
  const paths = parseLargeList(
    listPath.startsWith("/dev/shm/")
      ? new Uint8Array(
          await (await memoryArchive(listPath, (command) => run(command, false))).arrayBuffer(),
        )
      : await guest.readList(listPath),
  );
  if (!paths.length) return;
  const large = (position: Position, memory: boolean) =>
    bundleCommand(archive, workspace, position, { memory, sentParts, listed });
  yield* readLargeFiles(paths, stored, openBundles(archive, large, run, download, inMemory));
}
