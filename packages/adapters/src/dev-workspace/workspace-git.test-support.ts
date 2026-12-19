import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { safeGitEnv } from "./workspace-security.js";

export function commitFixture(repoPath: string, files: string[]) {
  const env = safeGitEnv({
    GIT_AUTHOR_NAME: "Test Dev",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test Dev",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoPath, env, encoding: "utf8" }).trim();
  if (!existsSync(path.join(repoPath, ".git"))) git("init", "-b", "main");
  git("add", "--", ...files);
  git("commit", "-qm", "fixture");
  return { repoPath, head: git("rev-parse", "HEAD") };
}
