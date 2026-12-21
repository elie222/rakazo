import { shellQuote } from "../../../computers/screens/computer-support.js";
import type { WorkspaceExport } from "../../../computers/workspace-export.js";

// Filter the exact NUL-delimited inventory that passed the full save limits.
// Never send filenames or the expected file digests in the command.
export function filterExport(plan: WorkspaceExport) {
  return `python3 -I -c ${shellQuote(script)} "$archive" ${shellQuote(JSON.stringify(plan.proofs))}`;
}

const script = String.raw`
import hashlib, json, os, stat, sys
archive, proofs = sys.argv[1], json.loads(sys.argv[2])
listing, sizes = archive+".list", archive+".sizes"
def matches(name, size, proof):
    with open(name, 'rb', opener=lambda p,f: os.open(p, f | os.O_NOFOLLOW | os.O_NONBLOCK)) as src:
        before = os.fstat(src.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size != size:
            return False
        digest = hashlib.sha256(name[2:] + b'\0' + (b'1' if before.st_mode & 0o111 else b'0'))
        for chunk in iter(lambda: src.read(1024*1024), b''):
            digest.update(chunk)
        after = os.lstat(name)
        return (os.path.samestat(before, after) and before.st_ctime_ns == after.st_ctime_ns
            and hashlib.sha256(digest.hexdigest().encode()).hexdigest() == proof)
used = []
with open(listing,'rb') as src, open(listing+'.delta','xb') as out, \
     open(sizes,'rb') as lengths, open(sizes+'.delta','xb') as kept:
    tail = b''
    for chunk in iter(lambda: src.read(65536), b''):
        names = (tail + chunk).split(b'\0')
        tail = names.pop()
        if len(tail) > 4096:
            sys.exit(1)
        for name in names:
            size = next(lengths)
            ident = hashlib.sha256(name[2:]).hexdigest()
            if name.startswith(b'./') and ident in proofs:
                try:
                    if matches(name,*proofs[ident]):
                        used.append(ident)
                        del proofs[ident]
                        continue
                except OSError:
                    pass
            kept.write(size)
            out.write(name + b'\0')
    if tail or lengths.read(1):
        sys.exit(1)
os.replace(sizes+'.delta',sizes)
os.replace(listing+'.delta',listing)
print('RKZ1',*used,'END')
`;
