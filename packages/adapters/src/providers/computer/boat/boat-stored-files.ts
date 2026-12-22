import { shellQuote } from "../../../computers/screens/computer-support.js";
import { MAX_PART_BYTES, OWN_PARTS_FILE_BYTES } from "../../../storage/home-archive.js";

/** Bounds the report of files left out: one hash per 8 MiB plus a path for each file. */
export const MAX_STORED_REPORT_BYTES = 64 * 1024 ** 2;
export const knownPartsPath = (archive: string) => `${archive}.known`;
export const storedReportPath = (archive: string) => `${archive}.stored`;

export type StoredFileLists = {
  /** The archive path the lists sit beside, always on disk. */
  archive: string;
  /**
   * Whether the known parts surely arrived. Only then does the worker read the report, so only
   * then may the computer leave anything out.
   */
  sentParts: boolean;
};

/**
 * Moves large files after the small ones in the inventory, and leaves out each one whose parts
 * are all known. Small files share parts, so a fixed order, apart from the large ones, keeps
 * those parts the same between saves. Any failure keeps the whole inventory, which copies everything.
 */
export function leaveOutStoredFiles({ archive, sentParts }: StoredFileLists, cleanup: string) {
  const report = shellQuote(storedReportPath(archive));
  const known = shellQuote(knownPartsPath(archive));
  const args = [sentParts ? known : "''", report, OWN_PARTS_FILE_BYTES, MAX_PART_BYTES];
  return [
    `if { : > ${report}; } 2>/dev/null && python3 -I -c ${shellQuote(script)} "$archive" ${args.join(" ")} 2>/dev/null; then`,
    `  mv -f -- "$archive.list.delta" "$archive.list" && mv -f -- "$archive.sizes.delta" "$archive.sizes" || { ${cleanup}; exit 2; }`,
    "else",
    '  rm -f -- "$archive.list.delta" "$archive.sizes.delta"',
    // A full disk may have no room for another file, so an empty report can replace the parts.
    `  { : > ${known} && mv -f -- ${known} ${report}; } 2>/dev/null || :`,
    "fi",
  ];
}

const script = String.raw`
import base64, hashlib, json, os, stat, sys
archive, known_path, report_path = sys.argv[1:4]
large, part_bytes = int(sys.argv[4]), int(sys.argv[5])
known = set()
if os.path.exists(known_path):
    with open(known_path, 'rb') as src:
        known.update(iter(lambda: src.read(32), b''))
def stored(name, size):
    with open(name, 'rb', opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW | os.O_NONBLOCK)) as src:
        before = os.fstat(src.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size != size:
            return None
        hashes, left = [], size
        while left:
            chunk = src.read(min(part_bytes, left))
            if not chunk:
                return None
            left -= len(chunk)
            digest = hashlib.sha256(chunk).hexdigest()
            if hashlib.sha256(digest.encode()).digest() not in known:
                return None
            hashes.append(digest)
        after = os.lstat(name)
        if not os.path.samestat(before, after) or before.st_ctime_ns != after.st_ctime_ns:
            return None
        return int(bool(before.st_mode & 0o111)), hashes
small, later = [], []
with open(archive+'.list', 'rb') as src, open(archive+'.sizes', 'rb') as sizes, \
     open(archive+'.list.delta', 'xb') as out, open(archive+'.sizes.delta', 'xb') as kept, \
     open(report_path, 'w') as report:
    tail = b''
    for chunk in iter(lambda: src.read(65536), b''):
        names = (tail + chunk).split(b'\0')
        tail = names.pop()
        for name in names:
            size = next(sizes)
            (later if int(size) >= large else small).append((name, size))
    if tail or sizes.read(1):
        sys.exit(1)
    for name, size in sorted(small):
        out.write(name + b'\0')
        kept.write(size)
    for name, size in sorted(later):
        found = None
        try:
            name[2:].decode('utf8')
            if known:
                found = stored(name, int(size))
        except (OSError, UnicodeDecodeError):
            pass
        if found:
            report.write(json.dumps([base64.b64encode(name[2:]).decode(), found[0], int(size), found[1]]) + '\n')
        else:
            out.write(name + b'\0')
            kept.write(size)
    report.write('END\n')
`;
