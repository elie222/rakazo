/**
 * Git config and hooks name programs that later git commands run, including the read-only ones
 * that skip approval, so writing them is as consequential as running a command. So is a `.git`
 * file, which points git at a directory holding them.
 */
const GIT_CONTROL_FILE =
  /(?:^|\/)(?:\.git$|\.git\/(?:.*\/)?(?:config(?:\.worktree)?$|hooks(?:\/|$))|\.gitconfig$|\.config\/git\/config$)/i;

export function writesGitControlFile(path: string): boolean {
  const normalized = path
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/+/g, "/")
    .replace(/(?:^|\/)\.(?=\/)/g, "");
  return GIT_CONTROL_FILE.test(normalized);
}

/**
 * Turns off the file-system monitor program a repository can name, for commands that skip
 * approval. Other configured programs (an external diff or a filter) need a config write, which
 * asks.
 */
export const READ_ONLY_GIT_ENVIRONMENT: Readonly<Record<string, string>> = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "core.fsmonitor",
  GIT_CONFIG_VALUE_0: "",
};
