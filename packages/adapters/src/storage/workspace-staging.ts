import type { FileHandle } from "node:fs/promises";
import { readdir, statfs } from "node:fs/promises";

import path from "node:path";
import { isStagingName } from "./home.js";

export function stagingPeers(directory: string) {
  return async () => {
    const names = await readdir(path.dirname(directory));
    const own = path.basename(directory);
    if (!names.includes(own)) throw new Error("Workspace staging directory disappeared");
    return names.filter((name) => name !== own && isStagingName(name)).length;
  };
}

const RESERVE = 2 * 1024 ** 3;
const STAGING_BATCH = 16 * 1024 ** 2;
const ENTRY_OVERHEAD = 4096;

async function freeBytes(directory: string) {
  const disk = await statfs(directory);
  return disk.bavail * disk.bsize;
}

/** Each writer registers a staging directory before measuring. Leave room for
 * every peer's outstanding batch, including writes not yet visible to statfs. */
export async function workspaceStaging(
  directory: string,
  measure = freeBytes,
  peers?: () => Promise<number>,
) {
  const remaining = async () => {
    const pending = peers ? (await peers()) * STAGING_BATCH : 0;
    return Math.max(0, (await measure(directory)) - RESERVE - pending);
  };
  const available = await remaining();
  let budget = Math.min(available, STAGING_BATCH);
  return {
    available,
    // Even empty files and directories consume space.
    async fits(bytes = ENTRY_OVERHEAD) {
      if (bytes > STAGING_BATCH) return false;
      if (bytes > budget) {
        const free = await remaining();
        if (bytes > free) return false;
        budget = Math.min(free, STAGING_BATCH);
      }
      budget -= bytes;
      return true;
    },
  };
}

export async function writeStagedChunk(
  handle: FileHandle,
  chunk: Uint8Array,
  reserve: (bytes: number) => Promise<void>,
) {
  for (let offset = 0; offset < chunk.byteLength; ) {
    const end = Math.min(offset + STAGING_BATCH, chunk.byteLength);
    await reserve(end - offset);
    while (offset < end) {
      const { bytesWritten } = await handle.write(chunk, offset, end - offset);
      offset += bytesWritten;
    }
  }
}
