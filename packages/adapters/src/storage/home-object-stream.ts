import type { Hash } from "node:crypto";

/** Passes the stream through while adding up its size, which is final once it has been read. */
export async function* counted<T extends Uint8Array>(
  source: AsyncIterable<T>,
  total: { bytes: number },
): AsyncGenerator<T> {
  for await (const chunk of source) {
    total.bytes += chunk.byteLength;
    yield chunk;
  }
}

export async function* tap<T extends Uint8Array>(
  source: AsyncIterable<T>,
  hash: Hash,
  signal?: AbortSignal,
): AsyncGenerator<T> {
  for await (const chunk of source) {
    signal?.throwIfAborted();
    hash.update(chunk);
    yield chunk;
  }
}
