import type { PortableFile } from "@rakazo/adapter-kit";
import { shouldSkipPortableWorkspaceFile } from "../storage/workspace-save-policy.js";

export const PORTABLE_TRANSFER_BATCH_BYTES = 8 * 1024 * 1024;

/** Bounds batches by count and bytes. A single larger file travels alone. */
export class PortableFileBatcher<T> {
  private files: T[] = [];
  private bytes = 0;

  constructor(
    private readonly maxFiles: number,
    private readonly size: (file: T) => number,
  ) {}

  /** Adds `file`, first handing back the current batch when `file` would overflow it. */
  add(file: T): T[] | undefined {
    const size = this.size(file);
    const full =
      this.files.length >= this.maxFiles || this.bytes + size > PORTABLE_TRANSFER_BATCH_BYTES
        ? this.take()
        : undefined;
    this.files.push(file);
    this.bytes += size;
    return full;
  }

  /** The batch so far, leaving an empty one. */
  take(): T[] {
    const files = this.files;
    this.files = [];
    this.bytes = 0;
    return files;
  }
}

/**
 * `items` in the non-empty transfer batches {@link PortableFileBatcher} groups them into, each
 * made only when the caller asks for it.
 */
export function* batchesOf<T>(
  items: Iterable<T>,
  maxFiles: number,
  size: (item: T) => number,
): Generator<T[]> {
  const batcher = new PortableFileBatcher<T>(maxFiles, size);
  for (const item of items) {
    const full = batcher.add(item);
    if (full?.length) yield full;
  }
  const last = batcher.take();
  if (last.length) yield last;
}

/**
 * Writes an imported workspace in transfer batches of at most `maxFiles` files, leaving out the
 * files a save never carries. With `signal`, an abort stops it before the next file or batch.
 */
export async function writePortableFilesInBatches(
  files: AsyncIterable<PortableFile>,
  maxFiles: number,
  write: (batch: PortableFile[]) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const batcher = new PortableFileBatcher<PortableFile>(
    maxFiles,
    (file) => file.content.byteLength,
  );
  const flush = async (batch: PortableFile[]) => {
    if (!batch.length) return;
    signal?.throwIfAborted();
    await write(batch);
  };
  signal?.throwIfAborted();
  for await (const file of files) {
    signal?.throwIfAborted();
    if (shouldSkipPortableWorkspaceFile(file.path)) continue;
    const full = batcher.add(file);
    if (full) {
      await flush(full);
      signal?.throwIfAborted();
    }
  }
  // A cancelled import that wrote nothing must not read as finished.
  signal?.throwIfAborted();
  await flush(batcher.take());
  signal?.throwIfAborted();
}
