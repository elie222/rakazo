import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { writesGitControlFileThroughLink } from "./run-file-links.js";

let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "write-links-"));
  await mkdir(join(root, ".git/hooks"), { recursive: true });
  await writeFile(join(root, ".git/config"), "");
  await mkdir(join(root, "src/hooks"), { recursive: true });
  await symlink(".git", join(root, "alias"));
  await symlink(".git/config", join(root, "notes.txt"));
  await symlink("missing/.git/config", join(root, "dangling"));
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
const throughLink = (path: string) =>
  writesGitControlFileThroughLink(sandbox as never, {} as never, path, {} as never);

it("finds a write that reaches git's config or hooks only through a link", async () => {
  for (const path of ["alias/config", "alias/hooks/pre-commit", "notes.txt", "./alias/config"]) {
    expect(await throughLink(path)).toBe(true);
  }
  // The path as written already asks, and ordinary files, new ones included, pass.
  for (const path of [".git/config", "src/hooks/use-data.ts", "new/dir/config", "dangling"]) {
    expect(await throughLink(path)).toBe(false);
  }
});
