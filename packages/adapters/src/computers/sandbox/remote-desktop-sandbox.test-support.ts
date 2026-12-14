import { workspaceArchive } from "../../storage/workspace-archive.test-support.js";
import type { CommandResult } from "./remote-desktop-sandbox.js";

const WORKSPACE = "/home/user/autobots-home/";

/**
 * Answers the export's archive script over a fake's in-memory files: one part holding every
 * workspace file, written beside the archive path the script names.
 */
export function fakeWorkspaceArchive(
  command: string,
  files: Map<string, { content: Uint8Array; mode: number }>,
): CommandResult | undefined {
  const archive = /archive=(\/tmp\/autobots-workspace-export-[\w-]+)/.exec(command)?.[1];
  if (!archive) return undefined;
  const workspace = [...files]
    .filter(([path]) => path.startsWith(WORKSPACE))
    .map(
      ([path, file]) =>
        [
          path.slice(WORKSPACE.length),
          { content: file.content, executable: (file.mode & 0o100) !== 0 },
        ] as const,
    );
  files.set(`${archive}.part.0000`, { content: workspaceArchive(workspace), mode: 0o600 });
  return { exitCode: 0, stdout: "1\n", stderr: "" };
}
