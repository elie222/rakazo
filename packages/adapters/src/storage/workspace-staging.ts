import { statfs } from "node:fs/promises";

const RESERVE = 2 * 1024 ** 3;
const RECHECK = 256 * 1024 ** 2;
const ENTRY_OVERHEAD = 4096;

async function freeBytes(directory: string) {
  const disk = await statfs(directory);
  return disk.bavail * disk.bsize;
}

/** Saves and cold restores share a volume. Recheck before writing beyond the
 * last measurement, or every 256 MiB to account for concurrent writers. */
export async function workspaceStaging(directory: string, measure = freeBytes) {
  const remaining = async () => Math.max(0, (await measure(directory)) - RESERVE);
  const available = await remaining();
  let budget = Math.min(available, RECHECK);
  return {
    available,
    // Even empty files and directories consume space.
    async fits(bytes = ENTRY_OVERHEAD) {
      if (bytes > budget) {
        const free = await remaining();
        if (bytes > free) return false;
        budget = Math.min(free, RECHECK);
      }
      budget -= bytes;
      return true;
    },
  };
}
