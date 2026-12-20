import type { WorkspaceExportLimits } from "@rakazo/adapter-kit";
import { shellQuote } from "../../../computers/screens/computer-support.js";

const MAX_PARTS = 32;
export const PARTS_READY = 87;

// Split the original inventory, never a fresh walk per part. A single large file
// still gets a chance to fit compressed. Keep the normal path for tiny disks
// that would otherwise require hundreds of API requests.
export const prepareParts = `python3 -I -c ${shellQuote(String.raw`
import hashlib, sys
archive, available = sys.argv[1], int(sys.argv[2])
budget = available * 3 // 4
def names(src):
    tail = b''
    for chunk in iter(lambda: src.read(65536), b''):
        items = (tail + chunk).split(b'\0')
        tail = items.pop()
        if len(tail) > 4096: raise ValueError()
        yield from items
    if tail: raise ValueError()
parts = []
def finish():
    out.close()
    parts.append('%d:%d:%s' % (count,total,digest.hexdigest()))

with open(archive+'.list','rb') as src, open(archive+'.sizes','rb') as sizes:
    count = total = 0
    for name in names(src):
        size = int(next(sizes))
        if count and total + size + (count+1)*2048 > budget:
            finish()
            if len(parts) >= ${MAX_PARTS}: sys.exit(0)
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
if len(parts) > 1:
    print('RKZPARTS', available, *parts, 'END')
    sys.exit(${PARTS_READY})
`)} "$archive" "$available"`;

export function parseParts(report: string, limits: WorkspaceExportLimits) {
  const tokens = report.trim().split(" ");
  const invalid = new Error("Invalid workspace archive inventory");
  if (tokens.shift() !== "RKZPARTS" || !/^\d{1,15}$/.test(tokens[0] ?? "")) throw invalid;
  const available = Number(tokens.shift());
  if (tokens.pop() !== "END" || tokens.length < 2 || tokens.length > MAX_PARTS) throw invalid;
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
