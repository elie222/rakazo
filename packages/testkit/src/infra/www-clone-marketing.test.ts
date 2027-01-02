import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const script = path.join(repoRoot, "apps/www/scripts/clone-marketing.sh");
const windows = process.platform === "win32";

describe.skipIf(windows)("marketing clone script", () => {
  it("passes the token through GIT_ASKPASS instead of the clone URL", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "rakazo-marketing-clone-"));
    try {
      const bin = path.join(directory, "bin");
      const work = path.join(directory, "work");
      const temp = path.join(directory, "tmp");
      const argsLog = path.join(directory, "args.log");
      const askpassLog = path.join(directory, "askpass.log");
      mkdirSync(bin, { recursive: true });
      mkdirSync(work, { recursive: true });
      mkdirSync(temp, { recursive: true });
      const git = path.join(bin, "git");
      writeFileSync(
        git,
        `#!/bin/sh
printf '%s\\n' "$@" >> "$GIT_ARGV_LOG"
if [ "$1" = "clone" ]; then
  for last in "$@"; do :; done
  mkdir -p "$last"
  printf 'export {};\\n' > "$last/edge.ts"
  "$GIT_ASKPASS" "Password for https://github.com:" >> "$ASKPASS_OUT"
fi
`,
      );
      chmodSync(git, 0o755);
      const token = "ghp_test_token_never_on_command_line";
      const result = spawnSync("/bin/sh", [script], {
        cwd: work,
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          TMPDIR: temp,
          GITHUB_MARKETING_TOKEN: token,
          MARKETING_REPO: "example/marketing",
          GIT_ARGV_LOG: argsLog,
          ASKPASS_OUT: askpassLog,
        },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Cloned marketing pages");
      const args = readFileSync(argsLog, "utf8");
      expect(args).not.toContain(token);
      expect(args).toContain("https://x-access-token@github.com/example/marketing.git");
      expect(args).toContain("remote\nset-url\norigin\nhttps://github.com/example/marketing.git");
      expect(readFileSync(askpassLog, "utf8").trim()).toBe(token);
      expect(readdirSync(temp)).toEqual([]);
      expect(readFileSync(path.join(work, "src/marketing-edge.ts"), "utf8")).toContain(
        "./marketing/edge",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
