import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runNamedProjectCheck } from "./workspace-checks.js";
import {
  applyWorkspaceFileEdit,
  captureWorkspaceSnapshot,
  cleanBaseTreeDigest,
  ensureTaskWorktree,
  listWorkspaceFiles,
  readWorkspaceFile,
  removeTaskWorktree,
  resolveBaseCommit,
  searchWorkspaceFiles,
  verifyLineFeedbackAnchor,
} from "./workspace-git.js";
import {
  listAuthorizedRepositories,
  matchesWriteScope,
  resolveAuthorizedRepository,
  validateProjectCheckCommand,
} from "./workspace-security.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSampleGitRepo(parentDir: string, name: string): { repoPath: string; head: string } {
  const repoPath = path.join(parentDir, name);
  mkdirSync(path.join(repoPath, "src"), { recursive: true });
  writeFileSync(
    path.join(repoPath, "package.json"),
    JSON.stringify({
      name,
      scripts: {
        test: "node --test src/format.test.mjs",
      },
    }),
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/format.mjs"),
    `export function formatBytes(bytes) {\n  if (bytes >= 1024 ** 4) return \`\${bytes / 1024 ** 4} TB\`;\n  return \`\${bytes} B\`;\n}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/format.test.mjs"),
    `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { formatBytes } from "./format.mjs";\ntest("formats bytes", () => {\n  assert.equal(formatBytes(512), "512 B");\n});\n`,
    "utf8",
  );
  writeFileSync(path.join(repoPath, ".env"), "SECRET_TOKEN=super-secret-value\n", "utf8");
  writeFileSync(path.join(repoPath, ".env.example"), "SECRET_TOKEN=replace-me\n", "utf8");
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test Dev",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test Dev",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: repoPath, env: gitEnv });
  execFileSync(
    "git",
    ["add", "package.json", "src/format.mjs", "src/format.test.mjs", ".env.example"],
    {
      cwd: repoPath,
      env: gitEnv,
    },
  );
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoPath, env: gitEnv });
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoPath,
    encoding: "utf8",
  }).trim();
  return { repoPath, head };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("dev-workspace security and real git operations", () => {
  it("lists only authorized repositories and rejects arbitrary or escaping repository keys", async () => {
    const rootsDir = makeTempDir("rakazo-roots-");
    const outsideDir = makeTempDir("rakazo-outside-");
    const { repoPath, head } = createSampleGitRepo(rootsDir, "alpha-repo");
    createSampleGitRepo(outsideDir, "secret-repo");

    const authorized = await listAuthorizedRepositories([rootsDir]);
    expect(authorized).toHaveLength(1);
    expect(authorized[0]?.canonicalPath).toBe(repoPath);
    expect(authorized[0]?.defaultBaseCommit).toBe(head);
    expect(authorized[0]?.detectedChecks.map((check) => check.name)).toContain("test");

    const resolved = await resolveAuthorizedRepository([rootsDir], authorized[0]!.repositoryKey);
    expect(resolved.canonicalPath).toBe(repoPath);

    await expect(resolveAuthorizedRepository([rootsDir], outsideDir)).rejects.toThrow(
      /authorized/i,
    );
    await expect(resolveAuthorizedRepository([rootsDir], "../secret-repo")).rejects.toThrow(
      /authorized/i,
    );
  });

  it("enforces path containment, symlink escape prevention, secret file blocking, and write scope", async () => {
    const rootsDir = makeTempDir("rakazo-roots-");
    const stateDir = makeTempDir("rakazo-state-");
    const outsideDir = makeTempDir("rakazo-outside-");
    writeFileSync(path.join(outsideDir, "host-secret.txt"), "top-secret-host-data", "utf8");
    const { repoPath, head } = createSampleGitRepo(rootsDir, "beta-repo");
    const baseCommit = await resolveBaseCommit(repoPath, "main");
    expect(baseCommit).toBe(head);

    const worktreePath = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-1",
      taskId: "task-1",
      generation: 1,
      repoPath,
      baseCommit,
    });

    // Symlink pointing outside the worktree must be blocked on read and write.
    symlinkSync(
      path.join(outsideDir, "host-secret.txt"),
      path.join(worktreePath, "src/escape.txt"),
    );

    await expect(
      readWorkspaceFile({ repoPath, worktreePath, baseCommit, relativePath: "src/escape.txt" }),
    ).rejects.toThrow(/Symlink escapes/i);
    await expect(
      readWorkspaceFile({ repoPath, worktreePath, baseCommit, relativePath: "../outside" }),
    ).rejects.toThrow(/escapes/i);
    await expect(
      readWorkspaceFile({ repoPath, worktreePath, baseCommit, relativePath: ".git/HEAD" }),
    ).rejects.toThrow(/sensitive path/i);
    await expect(
      readWorkspaceFile({ repoPath, worktreePath, baseCommit, relativePath: ".env" }),
    ).rejects.toThrow(/sensitive path/i);

    // .env.example is permitted.
    const example = await readWorkspaceFile({
      repoPath,
      worktreePath,
      baseCommit,
      relativePath: ".env.example",
    });
    expect(example.content).toContain("SECRET_TOKEN=replace-me");

    // Empty write scope blocks all writes; narrow scope blocks out-of-scope paths.
    expect(matchesWriteScope("src/format.mjs", [])).toBe(false);
    expect(matchesWriteScope("src/format.mjs", ["src/"])).toBe(true);
    expect(matchesWriteScope("package.json", ["src/"])).toBe(false);

    expect(() =>
      applyWorkspaceFileEdit({
        worktreePath,
        relativePath: "package.json",
        writeScope: ["src/"],
        content: "{}",
      }),
    ).toThrow(/outside the approved plan write scope/i);

    // Writing credential material is blocked.
    expect(() =>
      applyWorkspaceFileEdit({
        worktreePath,
        relativePath: "src/format.mjs",
        writeScope: ["src/"],
        content: "const key = '-----BEGIN PRIVATE KEY-----\\nabc';\n",
      }),
    ).toThrow(/credentials/i);

    await removeTaskWorktree(repoPath, worktreePath);
  });

  it("isolates parallel task worktrees, captures exact patches that git apply --check accepts, and verifies anchored feedback", async () => {
    const rootsDir = makeTempDir("rakazo-roots-");
    const stateDir = makeTempDir("rakazo-state-");
    const freshCloneDir = makeTempDir("rakazo-apply-");
    const { repoPath, head } = createSampleGitRepo(rootsDir, "gamma-repo");

    // Read-only listing and search work before any worktree exists.
    const listedBefore = await listWorkspaceFiles({ repoPath, baseCommit: head });
    expect(listedBefore).toContain("src/format.mjs");
    expect(listedBefore).not.toContain(".env");
    const searchBefore = await searchWorkspaceFiles({
      repoPath,
      baseCommit: head,
      query: "formatBytes",
    });
    expect(searchBefore.length).toBeGreaterThan(0);

    const wtA = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-1",
      taskId: "task-a",
      generation: 1,
      repoPath,
      baseCommit: head,
    });
    const wtB = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-1",
      taskId: "task-b",
      generation: 1,
      repoPath,
      baseCommit: head,
    });

    // Task A edits src/format.mjs and adds a new file src/pb.mjs.
    applyWorkspaceFileEdit({
      worktreePath: wtA,
      relativePath: "src/format.mjs",
      writeScope: ["src/"],
      content: `export function formatBytes(bytes) {\n  if (bytes >= 1024 ** 5) return \`\${bytes / 1024 ** 5} PB\`;\n  if (bytes >= 1024 ** 4) return \`\${bytes / 1024 ** 4} TB\`;\n  return \`\${bytes} B\`;\n}\n`,
    });
    applyWorkspaceFileEdit({
      worktreePath: wtA,
      relativePath: "src/pb.mjs",
      writeScope: ["src/"],
      content: `export const PETABYTE = 1024 ** 5;\n`,
    });

    // Task B stays completely untouched and clean; source repo stays untouched!
    const snapA = await captureWorkspaceSnapshot({ worktreePath: wtA, baseCommit: head });
    const snapB = await captureWorkspaceSnapshot({ worktreePath: wtB, baseCommit: head });
    expect(snapA.changedFiles.map((file) => file.path)).toEqual(["src/format.mjs", "src/pb.mjs"]);
    expect(snapA.treeDigest).not.toBe(cleanBaseTreeDigest(head));
    expect(snapB.changedFiles).toEqual([]);
    expect(snapB.treeDigest).toBe(cleanBaseTreeDigest(head));
    expect(readFileSync(path.join(repoPath, "src/format.mjs"), "utf8")).not.toContain("PB");

    // Exported patch applies cleanly to a fresh checkout at baseCommit!
    const clonePath = path.join(freshCloneDir, "clone");
    execFileSync("git", ["clone", repoPath, clonePath]);
    const patchFile = path.join(freshCloneDir, "candidate.patch");
    writeFileSync(patchFile, snapA.patchText, "utf8");
    execFileSync("git", ["apply", "--check", patchFile], { cwd: clonePath });

    // Valid line feedback anchor succeeds; stale or mismatched line fails with CONFLICT.
    expect(() =>
      verifyLineFeedbackAnchor({
        changedFiles: snapA.changedFiles,
        path: "src/format.mjs",
        side: "add",
        lineStart: 2,
        lineEnd: 2,
        selectedText: "1024 ** 5",
      }),
    ).not.toThrow();
    expect(() =>
      verifyLineFeedbackAnchor({
        changedFiles: snapA.changedFiles,
        path: "src/format.mjs",
        side: "add",
        lineStart: 2,
        lineEnd: 2,
        selectedText: "nonexistent text",
      }),
    ).toThrow(/no longer matches/i);

    await removeTaskWorktree(repoPath, wtA);
    await removeTaskWorktree(repoPath, wtB);
  });

  it("enforces check command allowlist and strips host environment secrets during check execution", async () => {
    expect(() =>
      validateProjectCheckCommand({ name: "bad", command: "bash", args: ["-c", "echo hi"] }),
    ).toThrow(/allowlist/i);
    expect(() =>
      validateProjectCheckCommand({
        name: "eval",
        command: "node",
        args: ["-e", "process.exit(0)"],
      }),
    ).toThrow(/Inline code evaluation/i);
    expect(() =>
      validateProjectCheckCommand({ name: "push", command: "git", args: ["push"] }),
    ).toThrow(/read-only git/i);

    const rootsDir = makeTempDir("rakazo-roots-");
    const stateDir = makeTempDir("rakazo-state-");
    const { repoPath, head } = createSampleGitRepo(rootsDir, "delta-repo");
    const wt = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-1",
      taskId: "task-check",
      generation: 1,
      repoPath,
      baseCommit: head,
    });

    // Add a test asserting DATABASE_URL is NOT leaked to the check subprocess.
    applyWorkspaceFileEdit({
      worktreePath: wt,
      relativePath: "src/env.test.mjs",
      writeScope: ["src/"],
      content: `import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("no host secrets", () => {\n  assert.equal(process.env.DATABASE_URL, undefined);\n  assert.equal(process.env.ENCRYPTION_KEY, undefined);\n});\n`,
    });

    const originalDbUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://host-secret-should-not-leak";
    try {
      const result = await runNamedProjectCheck({
        worktreePath: wt,
        checkCommand: { name: "unit", command: "node", args: ["--test", "src/env.test.mjs"] },
      });
      expect(result.status).toBe("passed");
      expect(result.exitCode).toBe(0);
    } finally {
      if (originalDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDbUrl;
      await removeTaskWorktree(repoPath, wt);
    }
  });
});
