import path from "node:path";
import { shellQuote } from "../../../computers/screens/computer-support.js";

/** Keep the archive outside the workspace so it cannot include itself. */
export const BOAT_ARCHIVE_PREFIX = "/tmp/rakazo-workspace-archive-";

/**
 * Stops and removes what earlier exports left behind. A worker that exits mid-save cannot clean
 * up, and its archive command keeps writing gigabytes. A save claims the computer first, so any
 * archive but `archive` belongs to a save that can no longer publish.
 */
export function removeLeftoversCommand(archive: string, directories = ["/tmp/", "/dev/shm/"]) {
  const name = path.basename(BOAT_ARCHIVE_PREFIX);
  return [
    `own=${shellQuote(path.basename(archive))}`,
    // This command's own text holds the pattern, which does not match itself.
    `for pid in $(pgrep -f '${name}[0-9a-f]{8}-' 2>/dev/null); do`,
    `  args=$(tr '\\0' ' ' 2>/dev/null < "/proc/$pid/cmdline") || continue`,
    '  case "$args" in ""|*"$own"*) ;; *) kill -KILL "$pid" 2>/dev/null ;; esac',
    "done",
    `find ${directories.map(shellQuote).join(" ")} -maxdepth 1 -type f -name '${name}*' ! -name "$own*" -delete 2>/dev/null`,
  ].join("\n");
}
