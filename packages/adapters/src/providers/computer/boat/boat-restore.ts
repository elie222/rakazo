import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { SandboxRateLimitError, SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { retry } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { shellQuote } from "../../../computers/screens/computer-support.js";

const compress = promisify(gzip);
const RESTORE_UPLOAD_CONCURRENCY = 4;

// Python gzip reads concatenated frames. Group them by wire size so highly
// compressible homes need fewer signed PUTs while retries stay bounded.
export async function uploadRestore(
  archive: AsyncIterable<Uint8Array> | ((signal: AbortSignal) => AsyncIterable<Uint8Array>),
  put: (index: number, bytes: Uint8Array, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
  partSize = 16 * 1024 * 1024,
  concurrency = RESTORE_UPLOAD_CONCURRENCY,
) {
  const hash = createHash("sha256");
  const part = Buffer.allocUnsafe(partSize);
  const maxInFlight = Math.max(1, concurrency);
  const cancel = new AbortController();
  const uploadSignal = AbortSignal.any([signal, cancel.signal]);
  let used = 0;
  let count = 0;
  let completed = 0;
  let uploadedBytes = 0;
  let failed = false;
  let firstError: unknown;
  const inFlight = new Set<Promise<void>>();
  const frames: Buffer[] = [];
  let pending = 0;
  const upload = async () => {
    while (inFlight.size >= maxInFlight) {
      await Promise.race(inFlight);
      if (failed) throw firstError;
    }
    uploadSignal.throwIfAborted();
    const index = count++;
    const bytes = frames.length === 1 ? frames[0]! : Buffer.concat(frames, pending);
    frames.length = 0;
    pending = 0;
    const task = retry(
      async () => {
        uploadSignal.throwIfAborted();
        await put(index, bytes, uploadSignal);
      },
      {
        signal: uploadSignal,
        attempts: 4,
        retryable: (error) =>
          error instanceof SandboxUnresponsiveError || error instanceof SandboxRateLimitError,
        onRetry: () =>
          getLogger().warn("computer.restore_part_retry", { provider: "boat", part: index }),
      },
    )
      .then(() => {
        completed++;
        uploadedBytes += bytes.length;
        if (completed % 16 === 0)
          getLogger().info("computer.restore_progress", {
            provider: "boat",
            parts: completed,
            uploadedBytes,
          });
      })
      .catch((error) => {
        if (!failed) {
          failed = true;
          firstError = error;
          cancel.abort(error);
        }
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };
  const flush = async () => {
    uploadSignal.throwIfAborted();
    const frame = await compress(part.subarray(0, used), { level: 1 });
    used = 0;
    if (pending && pending + frame.length > partSize) await upload();
    frames.push(frame);
    pending += frame.length;
    if (pending >= partSize) await upload();
  };
  try {
    const source = typeof archive === "function" ? archive(uploadSignal) : archive;
    for await (const chunk of source) {
      uploadSignal.throwIfAborted();
      hash.update(chunk);
      for (let offset = 0; offset < chunk.length; ) {
        const size = Math.min(partSize - used, chunk.length - offset);
        part.set(chunk.subarray(offset, offset + size), used);
        used += size;
        offset += size;
        if (used === partSize) await flush();
      }
    }
    if (used) await flush();
    if (pending) await upload();
    await Promise.all(inFlight);
    if (failed) throw firstError;
  } catch (error) {
    const primary = failed ? firstError : error;
    if (!cancel.signal.aborted) cancel.abort(primary);
    await Promise.allSettled(inFlight);
    throw primary;
  }
  return { digest: hash.digest("hex"), count, uploadedBytes };
}

// Decode the same directory/regular-file-only format as packHome. Run isolated
// from guest Python modules and never extract into a tree containing old links.
export function restoreCommand(home: string, parts: string, count: number, digest: string) {
  return `python3 -I -c ${shellQuote(unpack)} ${shellQuote(home)} ${shellQuote(parts)} ${count} ${shellQuote(digest)}`;
}

const unpack = String.raw`
import errno, gzip, hashlib, os, shutil, struct, sys, tempfile
from pathlib import Path
phase = 'stage'
part = 0
def failure(kind, error, traceback):
    # Never emit an exception message or traceback containing user paths.
    print('RKZH', phase, getattr(error, 'errno', None) or 0, part, file=sys.stderr)
sys.excepthook = failure
home, parts = map(Path, sys.argv[1:3])
home = home.parent.resolve() / home.name
count, digest = int(sys.argv[3]), sys.argv[4]
os.umask(0o077)
def frames():
    global phase, part
    for part in range(count):
        previous, phase = phase, 'transfer'
        with gzip.open(parts / str(part), 'rb') as f:
            while chunk := f.read(1024 * 1024):
                phase = previous
                yield memoryview(chunk)
                previous, phase = phase, 'transfer'
        phase = previous
stream = frames()
pending = memoryview(b'')
verified = hashlib.sha256()
def read(n, header=True):
    global pending
    out = bytearray()
    while len(out) < n:
        if not pending:
            pending = next(stream)
        take = min(n-len(out),len(pending))
        out.extend(pending[:take])
        pending = pending[take:]
    if header:
        verified.update(out)
    return out
with tempfile.TemporaryDirectory(dir=home.parent, prefix='.rakazo-restore-') as tmp:
    stage = Path(tmp) / 'new'
    stage.mkdir()
    phase = 'decode'
    if read(5) != b'RKZH\x01':
        raise ValueError('invalid archive')
    while True:
        phase = 'decode'
        kind = read(1)[0]
        if kind == 0:
            break
        name = read(int.from_bytes(read(2),'big')).decode()
        if any(p in ('','.','..') for p in name.split('/')):
            raise ValueError('invalid path')
        phase = 'stage'
        target = stage / name
        if kind == 1:
            target.mkdir()
            continue
        if kind not in (2,3):
            raise ValueError('invalid entry')
        mode,size = struct.unpack('>HQ',read(10))
        with target.open('x+b') as f:
            if kind == 3:
                phase = 'reuse'
                expected = read(32)
                src = home / name
                if src.resolve() != src:
                    raise ValueError('linked restore base')
                with src.open('rb') as existing:
                    shutil.copyfileobj(existing, f, 1024*1024)
                if f.tell() != size:
                    raise ValueError('restore base changed')
            else:
                while size:
                    data = read(min(size,1024*1024),False)
                    f.write(data)
                    size -= len(data)
            os.fchmod(f.fileno(),0o700 if mode & 0o100 else 0o600)
            f.seek(0)
            check = hashlib.sha256(name.encode()+b'\x00') if kind == 3 else verified
            while data := f.read(1024*1024):
                check.update(data)
            if kind == 3 and check.digest() != expected:
                raise ValueError('restore base changed')
    phase = 'verify'
    if pending or next(stream,None) or verified.hexdigest() != digest:
        raise ValueError('restore verification failed')
    phase = 'exchange'
    # A single rename atomically installs over a missing or empty directory,
    # even on filesystems that reject RENAME_EXCHANGE. Keep the old home until installation succeeds.
    try:
        stage.replace(home)
    except OSError as error:
        if error.errno not in (errno.ENOTEMPTY, errno.EEXIST):
            raise
        # Prefer an atomic swap for populated directories.
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        if sys.platform == 'darwin':
            rc = libc.renamex_np(bytes(stage),bytes(home),2)
        else:
            rc = libc.renameat2(-100,bytes(stage),-100,bytes(home),2)
        if rc:
            code = ctypes.get_errno()
            if code not in (errno.EINVAL, errno.ENOSYS, errno.EOPNOTSUPP):
                raise OSError(code,'could not exchange workspace')
            # The boot claim excludes other starts and restorePending prevents
            # saving a partial install. Keep the backup outside automatic cleanup
            # so even a failed rollback cannot delete the previous workspace.
            old = Path(tempfile.mkdtemp(dir=home.parent, prefix='.rakazo-previous-'))
            try:
                home.replace(old)
            except BaseException:
                old.rmdir()
                raise
            try:
                stage.replace(home)
            except BaseException:
                old.rename(home)
                raise
            phase = 'cleanup'
            shutil.rmtree(old)
    phase = 'cleanup'
`;

// Only path-bound digests leave the guest. Limit the index to 100k files; a miss
// just sends that file in full. Follow neither directory nor file links.
export function inventoryCommand(home: string, index: string) {
  return `python3 -I -c ${shellQuote(inventory)} ${shellQuote(home)} ${shellQuote(index)}`;
}

export function parseInventory(bytes: Uint8Array): Set<string> {
  return new Set(
    Buffer.from(bytes)
      .toString("ascii")
      .split("\n")
      .filter((line) => line.length === 64),
  );
}

const inventory = String.raw`
import hashlib, os, stat, sys
home, index = sys.argv[1:]
with open(index,'x') as out:
    for base, _, names, fd in os.fwalk(home):
        for name in names:
            try:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode) or not info.st_size:
                    continue
                path = os.path.relpath(os.path.join(base,name),home)
                h = hashlib.sha256(os.fsencode(path)+b'\x00')
                with os.fdopen(os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd),'rb') as f:
                    while data := f.read(1024*1024):
                        h.update(data)
                out.write(h.hexdigest()+'\n')
                if out.tell() >= 6500000:
                    sys.exit(0)
            except OSError:
                continue
`;
