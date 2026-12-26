import type { WorkspaceExportLimits } from "@rakazo/adapter-kit";
import {
  ARCHIVE_TOLERATED_ERRORS,
  onlyArchiveErrors,
} from "../../../computers/sandbox/workspace-shell.js";
import { shellQuote } from "../../../computers/screens/computer-support.js";
import { ExportCacheMiss } from "../../../computers/workspace-export.js";
import { workspaceTarOptions } from "../../../storage/workspace-save-policy.js";
import type { BoatCommandResult } from "./boat-command-result.js";
import { BOAT_LISTING_UNREADABLE } from "./boat-command-result.js";

const MAX_PARTS = 4096;
export const USE_MEMORY = 88;
// Plan batches against guest memory independently of the per-command output cap.
const memoryLimit = 32 * 1024 ** 2;
// Boat keeps command output on disk, so stay on /tmp while it can fit a batch.
const minDiskSpace = 16 * 1024 ** 2;
const chunkBytes = 640 * 1024;
const free = (dir: string) => `$(df -B1 --output=avail ${dir} 2>/dev/null | tail -1 | tr -d " ")`;

const remainingMemory = free("/dev/shm");

export function archiveSpace(memory: boolean, diskOnly = false) {
  if (diskOnly) return [`available=${free("/tmp")}`];
  if (memory)
    return [
      `available=${remainingMemory}`,
      `if [ "$available" -gt ${memoryLimit} ]; then available=${memoryLimit}; fi`,
    ];
  return [
    `available=${free("/tmp")}`,
    `if [ "$available" -lt ${minDiskSpace} ] && [ -w /dev/shm ]; then`,
    `  shared=${remainingMemory}`,
    `  if [ "$shared" -gt "$available" ]; then exit ${USE_MEMORY}; fi`,
    "fi",
  ];
}
export const PARTS_READY = 87;
/** The computer can send its files part by part instead of as one archive. */
export const PACKED = 89;

const inventoryNames = String.raw`def names(src):
    tail = b''
    for chunk in iter(lambda: src.read(65536), b''):
        items = (tail + chunk).split(b'\0')
        tail = items.pop()
        if len(tail) > 4096: raise ValueError()
        yield from items
    if tail: raise ValueError()
`;

// Only on refusal. The guest reports fixed counters, never paths or file contents.
export const reportLimit = `echo "$counts"; python3 -I -c ${shellQuote(String.raw`
import sys
${inventoryNames}
counts = [0] * 8
with open(sys.argv[1]+'.list','rb') as src, open(sys.argv[1]+'.sizes','rb') as sizes:
    for name in names(src):
        if name.startswith(b'./.browser-profiles/'): i = 4
        elif b'/.git/' in name: i = 2
        elif name.lower().endswith((b'.tar', b'.tar.gz', b'.tar.xz', b'.tar.zst', b'.tgz', b'.zip', b'.7z', b'.rar')): i = 0
        else: i = 6
        counts[i] += 1
        counts[i+1] += int(next(sizes))
    if sizes.read(1): raise ValueError()
print(*counts)
`)} "$archive" 2>/dev/null || :`;

export function parseSelection(output: string) {
  const [total, report] = output.trim().split("\n");
  const counts = /^(\d+) (\d+)$/.exec(total ?? "");
  const files = Number(counts?.[1]);
  const bytes = Number(counts?.[2]);
  if (!Number.isSafeInteger(files) || !Number.isSafeInteger(bytes)) return;
  const selected = { files, bytes };
  if (!report || !/^(?:\d{1,16} ){7}\d{1,16}$/.test(report)) return selected;
  const values = report.split(" ").map(Number);
  const kinds = ["archives", "git", "browser", "other"] as const;
  const groups = kinds.map((kind, index) => ({
    kind,
    files: values[2 * index]!,
    bytes: values[2 * index + 1]!,
  }));
  if (
    groups.some((g) => !g.files && g.bytes) ||
    groups.reduce((n, g) => n + g.files, 0) !== files ||
    groups.reduce((n, g) => n + g.bytes, 0) !== bytes
  )
    return selected;
  return { ...selected, groups: groups.filter((g) => g.files > 0) };
}

// Include tar headers and padding even when the raw file bytes fit on disk.
const entryOverhead = 2048;
const needsParts = `if [ "$files" -gt 0 ] && [ "$available" -gt 0 ] && [ "$((bytes + files * ${entryOverhead}))" -gt "$((available * 3 / 4))" ]; then`;

// Split the original inventory, never a fresh walk per part. A single large file
// streams without staging. Bound the part report below the command output limit.
export const prepareParts = `python3 -I -c ${shellQuote(String.raw`
import hashlib, sys
archive, available = sys.argv[1], int(sys.argv[2])
budget = available * 3 // 4
${inventoryNames}
parts = []
def finish():
    out.close()
    parts.append('%d:%d:%s' % (count,total,digest.hexdigest()))

with open(archive+'.list','rb') as src, open(archive+'.sizes','rb') as sizes:
    count = total = 0
    for name in names(src):
        size = int(next(sizes))
        if count and total + size + (count+1)*${entryOverhead} > budget:
            finish()
            if len(parts) >= ${MAX_PARTS}:
                sys.exit(1)
            count = total = 0
        if not count:
            out = open(archive+'.part.'+str(len(parts)), 'xb')
            digest = hashlib.sha256()
        out.write(name+b'\0')
        digest.update(name+b'\0')
        total += size
        count += 1
    if sizes.read(1): raise ValueError()
    if count: finish()
if len(parts) > 1 or (len(parts) == 1 and total > budget):
    print('RKZPARTS', available, *parts, 'END')
    sys.exit(${PARTS_READY})
`)} "$archive" "$available"`;

export function planArchiveParts(memory: boolean, cleanup: string) {
  return [
    // The inventory occupies memory until the part lists replace it.
    ...(memory ? [...archiveSpace(true), `[ "$available" -gt 0 ] || { ${cleanup}; exit 1; }`] : []),
    needsParts,
    `  ${prepareParts}`,
    "  status=$?",
    `  if [ "$status" -ne 0 ]; then ${cleanup}`,
    // Many small lists can consume more pages than the original inventory.
    ...(memory
      ? [
          `    if [ "$status" -eq ${PARTS_READY} ]; then [ "${remainingMemory}" -ge "$((available * 3 / 4))" ] || exit 1; fi`,
        ]
      : []),
    '    exit "$status"',
    "  fi",
    '  rm -f -- "$archive.part."[0-9]*',
    "fi",
  ];
}

// Boat signed URLs cannot read /dev/shm. Transfer one bounded slice at a
// time and reject incomplete output before the tar reader can accept it.
export async function memoryArchive(
  archive: string,
  run: (command: string) => Promise<BoatCommandResult>,
) {
  const file = shellQuote(archive);
  const failure = new Error("Could not transfer in-memory workspace archive");
  async function slice(index: number) {
    const result = await run(
      `set -o pipefail; stat -c %s -- ${file} && dd if=${file} bs=${chunkBytes} skip=${index} count=1 status=none | base64 -w0`,
    );
    if (result.exitCode !== 0 || result.timedOut || result.stdoutTruncated) throw failure;
    const newline = result.stdout.indexOf("\n");
    const size = Number(result.stdout.slice(0, newline));
    if (newline < 1 || !Number.isSafeInteger(size) || size <= 0 || size > memoryLimit)
      throw failure;
    const bytes = Buffer.from(result.stdout.slice(newline + 1), "base64");
    if (bytes.length !== Math.min(chunkBytes, size - index * chunkBytes)) throw failure;
    return { bytes, size };
  }
  const first = await slice(0);
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const chunk = index === 0 ? first : await slice(index);
        if (chunk.size !== first.size) throw failure;
        controller.enqueue(chunk.bytes);
        index++;
        if (index * chunkBytes >= first.size) controller.close();
      },
    }),
    { headers: { "content-length": String(first.size) } },
  );
}

export function archiveOutput(
  result: BoatCommandResult,
  limits: WorkspaceExportLimits | undefined,
  reusing: boolean,
) {
  if (result.stdoutTruncated && reusing) throw new ExportCacheMiss();
  const reuseReport = reusing ? result.stdout : undefined;
  if (result.exitCode !== PARTS_READY || !limits || result.timedOut || result.stdoutTruncated)
    return { reuseReport };
  const newline = reusing ? result.stdout.indexOf("\n") : -1;
  if (reusing && newline < 0) throw new ExportCacheMiss();
  return {
    reuseReport: reuseReport?.slice(0, newline),
    ...parseParts(result.stdout.slice(newline + 1), limits),
  };
}

export function parseParts(report: string, limits: WorkspaceExportLimits) {
  const tokens = report.trim().split(" ");
  const invalid = new Error("Invalid workspace archive inventory");
  if (tokens.shift() !== "RKZPARTS" || !/^\d{1,15}$/.test(tokens[0] ?? "")) throw invalid;
  const available = Number(tokens.shift());
  if (tokens.pop() !== "END" || tokens.length < 1 || tokens.length > MAX_PARTS) throw invalid;
  let bytes = 0;
  let files = 0;
  const parts = tokens.map((token) => {
    const match = /^([1-9]\d{0,8}):(\d{1,15}):([a-f0-9]{64})$/.exec(token);
    if (!match) throw invalid;
    const maxFiles = Number(match[1]);
    const maxBytes = Number(match[2]);
    files += maxFiles;
    bytes += maxBytes;
    if (files > limits.maxFiles || bytes > limits.maxBytes) throw invalid;
    return { maxFiles, maxBytes, digest: match[3]! };
  });
  return { available, bytes, parts };
}

export function archivePartCommand(
  archive: string,
  index: number,
  digest: string,
  workspace: string,
) {
  return [
    `archive=${shellQuote(archive)}`,
    `cd ${shellQuote(workspace)} || exit 2`,
    `mv -- "$archive.part.${index}" "$archive.list" || exit 2`,
    `echo ${shellQuote(digest)}"  $archive.list" | sha256sum -c --status || exit 2`,
    ...archiveListing(),
    'rm -f -- "$archive.errors" "$archive.list"',
    'exit "$status"',
  ].join("\n");
}

export function archiveListing() {
  // Boat has always accepted a file that shrank mid-archive.
  const allowed = [...ARCHIVE_TOLERATED_ERRORS, "padding with zeros"];
  return [
    `tar --create ${workspaceTarOptions.join(" ")} --null --no-recursion --files-from="$archive.list" --use-compress-program="gzip -1" --file="$archive" 2> "$archive.errors"`,
    "status=$?",
    'if [ "$status" -eq 1 ]; then status=0;',
    `elif [ "$status" -eq 2 ] && ${onlyArchiveErrors("errors", allowed)}; then status=0;`,
    "fi",
    `if [ "$status" -ne 0 ] && grep -q 'Permission denied$' "$archive.errors"; then status=${BOAT_LISTING_UNREADABLE}; fi`,
    'if [ "$status" -ne 0 ]; then echo "RKZSPACE $available $bytes" >&2; cat "$archive.errors" >&2; fi',
  ];
}
