import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { Sandbox } from "@clusterbase/sdk";
import type { PortableFile, WorkspaceExportLimits } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import { readWorkspaceArchive } from "../../../storage/workspace-archive.js";
import {
  workspaceSaveFindCommand,
  workspaceTarOptions,
} from "../../../storage/workspace-save-policy.js";

type WorkspaceSandbox = {
  commands: Pick<Sandbox["commands"], "run">;
  files: Pick<Sandbox["files"], "uploadStream" | "downloadStream">;
};

const ROOT = "/workspace";

async function run(
  sandbox: WorkspaceSandbox,
  program: string,
  args: string[],
  signal: AbortSignal,
) {
  const result = await sandbox.commands.run(program, args, {
    workingDir: ROOT,
    signal,
    timeoutSeconds: 180,
    timeoutMs: 185_000,
  });
  if (result.exitCode !== 0 || result.timedOut || result.error)
    throw new Error(
      `Clusterbase workspace command failed: ${(result.error || result.stderr || result.stdout).slice(-512)}`,
    );
  return result.stdout;
}

// The workspace save policy prunes .cache before descending. Simultaneous saves
// therefore never collect an upload or a partially written archive.
export async function* scratch(sandbox: WorkspaceSandbox, signal: AbortSignal) {
  const dir = `.rakazo-transfer-${randomUUID()}`;
  await run(sandbox, "mkdir", ["-m", "700", "--", dir], signal);
  try {
    await run(sandbox, "mkdir", ["--", `${dir}/.cache`], signal);
    yield `${dir}/.cache`;
  } finally {
    await bestEffort(
      "remove Clusterbase transfer files",
      run(sandbox, "rm", ["-rf", "--", dir], AbortSignal.timeout(10_000)),
    );
  }
}

export async function* exportFiles(
  sandbox: WorkspaceSandbox,
  signal: AbortSignal,
  limits?: WorkspaceExportLimits,
) {
  for await (const dir of scratch(sandbox, signal)) {
    // pipefail makes an unreadable or changing file fail the checkpoint before it can be committed.
    const archive = `${dir}/home.tar.gz`;
    await run(
      sandbox,
      "bash",
      [
        "-euo",
        "pipefail",
        "-c",
        `${workspaceSaveFindCommand()} -print0 | tar --null --no-recursion ${workspaceTarOptions.join(" ")} -T - -cf - | gzip -1 > "$1"`,
        "workspace-export",
        archive,
      ],
      signal,
    );
    yield* readWorkspaceArchive(sandbox.files.downloadStream(archive, { signal }), limits);
  }
}

export async function readWorkspaceFile(
  sandbox: WorkspaceSandbox,
  path: string,
  signal: AbortSignal,
  maxBytes = 64 * 1024 * 1024,
): Promise<Uint8Array> {
  try {
    return await buffer(sandbox.files.downloadStream(path, { maxBytes, signal }));
  } catch (error) {
    const { SandboxError } = await import("@clusterbase/sdk");
    if (error instanceof SandboxError && error.code === "transfer_limit")
      throw new SandboxFileTooLargeError(maxBytes);
    throw error;
  }
}

// Set permissions before publication and never follow a destination directory symlink.
const INSTALL_FILE = `
import os, pwd, sys
uid = pwd.getpwnam("cluster-desktop").pw_uid
source, dest, mode = sys.argv[1:]
flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
parent = os.open('.', flags)
*directories, name = dest.split('/')
for directory in directories:
    try:
        os.mkdir(directory, 0o755, dir_fd=parent)
        os.chown(directory, uid, -1, dir_fd=parent, follow_symlinks=False)
    except FileExistsError:
        pass
    child = os.open(directory, flags, dir_fd=parent)
    os.close(parent)
    parent = child
os.chown(source, uid, -1, follow_symlinks=False)
os.chmod(source, int(mode, 8), follow_symlinks=False)
os.replace(source, name, dst_dir_fd=parent)
`;

export async function installFiles(
  sandbox: WorkspaceSandbox,
  files: AsyncIterable<PortableFile> | PortableFile[],
  signal: AbortSignal,
) {
  for await (const dir of scratch(sandbox, signal)) {
    for await (const file of files) {
      if (file.path.split("/").some((p) => !p || p === "." || p === ".."))
        throw new Error("Invalid workspace path");
      const source = `${dir}/upload`;
      await sandbox.files.uploadStream(source, Readable.from([file.content]), {
        size: file.content.byteLength,
        signal,
      });
      await run(
        sandbox,
        "python3",
        ["-c", INSTALL_FILE, source, file.path, file.executable ? "755" : "644"],
        signal,
      );
    }
  }
}
