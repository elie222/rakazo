import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { writeReachesCommandControlFile } from "./run-file-links.js";

let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "write-links-"));
  await mkdir(join(root, ".git/hooks"), { recursive: true });
  await writeFile(join(root, ".git/config"), "");
  await mkdir(join(root, "src/hooks"), { recursive: true });
  await symlink(".git", join(root, "alias"));
  await symlink(".git/config", join(root, "notes.txt"));
  await writeFile(join(root, ".bash_profile"), "");
  await symlink(".bash_profile", join(root, "profile-link"));
  await symlink("missing/.git/config", join(root, "dangling"));
  // A checkout whose git directory is kept elsewhere, as --separate-git-dir makes.
  await mkdir(join(root, "meta/objects"), { recursive: true });
  await mkdir(join(root, "meta/refs"), { recursive: true });
  await mkdir(join(root, "meta/hooks"), { recursive: true });
  await writeFile(join(root, "meta/HEAD"), "ref: refs/heads/main\n");
});
afterAll(() => rm(root, { recursive: true, force: true }));

// Runs the check's command with bash in the folder, as a computer runs it in the bot's home.
const sandbox = {
  async *execute(_computer: unknown, request: { argv: string[] }) {
    const [file, ...args] = request.argv;
    try {
      const { stdout } = await promisify(execFile)(file!, args, { cwd: root });
      yield { type: "stdout" as const, data: stdout };
      yield { type: "exit" as const, code: 0 };
    } catch {
      yield { type: "exit" as const, code: 1 };
    }
  },
};
const reaches = (path: string) =>
  writeReachesCommandControlFile(sandbox as never, {} as never, path, {} as never);

it("finds a write that lands in git config/hooks or shell startup files through links", async () => {
  for (const path of [
    ".git/config",
    "alias/config",
    "alias/config.worktree",
    "alias/hooks/pre-commit",
    "notes.txt",
    "./alias/config",
    "meta/config",
    "meta/hooks/post-checkout",
    "profile-link",
  ]) {
    expect(await reaches(path)).toBe(true);
  }
  for (const path of ["src/hooks/use-data.ts", "new/dir/config", "dangling", "meta/description"]) {
    expect(await reaches(path)).toBe(false);
  }
});
