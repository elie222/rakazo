import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runBuiltinPatchWhitespaceCheck, runNamedProjectCheck } from "./workspace-checks.js";
import {
  applyWorkspaceFileEdit,
  captureWorkspaceSnapshot,
  ensureTaskWorktree,
  removeTaskWorktree,
} from "./workspace-git.js";
import {
  BUILTIN_PATCH_WHITESPACE_CHECK,
  detectAuthorizedChecksAtCommit,
  resolveSavedProjectCheckAtCommit,
  safeGitEnv,
} from "./workspace-security.js";

const LOCAL_CHECK_IMAGE = "rakazo/computer:local";

const LINT_IMAGE = "rakazo/projects-checks:local";

function hasLocalDockerImage(image: string): boolean {
  try {
    execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", image], {
      stdio: "ignore",
      timeout: 5_000,
    });
    return true;
  } catch (cause) {
    if (process.env.REQUIRE_WORKSPACE_CHECK_DOCKER === "1") {
      throw new Error(`Required local Docker image ${image} is unavailable`, { cause });
    }
    return false;
  }
}

const describeDocker = hasLocalDockerImage(LOCAL_CHECK_IMAGE) ? describe : describe.skip;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createCheckRepo(parentDir: string, name: string): { repoPath: string; head: string } {
  const repoPath = path.join(parentDir, name);
  mkdirSync(path.join(repoPath, "src"), { recursive: true });
  writeFileSync(path.join(repoPath, ".gitignore"), "*.log\n", "utf8");
  writeFileSync(
    path.join(repoPath, "package.json"),
    JSON.stringify({
      name,
      scripts: {
        test: "node --test src/check.test.mjs",
      },
    }),
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/math.mjs"),
    "export function add(a, b) {\n  return a + b;\n}\n",
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/check.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { existsSync, writeFileSync } from "node:fs";',
      'import { test } from "node:test";',
      'import { add } from "./math.mjs";',
      'test("isolated sandbox verification", () => {',
      "  assert.equal(add(2, 3), 5);",
      "  assert.equal(process.env.DATABASE_URL, undefined);",
      "  assert.equal(process.env.ENCRYPTION_KEY, undefined);",
      "  assert.equal(process.getuid?.(), 65534);",
      '  assert.equal(existsSync(".git"), false);',
      '  assert.equal(existsSync(".env"), false);',
      '  assert.equal(existsSync("ignored.log"), false);',
      '  assert.equal(existsSync("CLAUDE.md"), false);',
      '  assert.equal(existsSync("/var/run/docker.sock"), false);',
      '  assert.throws(() => writeFileSync("/etc/should-fail", "x"));',
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(path.join(repoPath, "AGENTS.md"), "# Rules\n", "utf8");
  symlinkSync("AGENTS.md", path.join(repoPath, "CLAUDE.md"));
  writeFileSync(path.join(repoPath, ".env"), "SECRET_TOKEN=must-not-enter-container\n", "utf8");

  return commitFixture(repoPath, [".gitignore", "package.json", "src", "AGENTS.md", "CLAUDE.md"]);
}

function commitFixture(repoPath: string, files: string[]) {
  const gitEnv = safeGitEnv({
    GIT_AUTHOR_NAME: "Test Dev",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test Dev",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoPath, env: gitEnv });
  execFileSync("git", ["add", ...files], { cwd: repoPath, env: gitEnv });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoPath, env: gitEnv });
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoPath,
    env: gitEnv,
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

describe("dev-workspace check runner defaults and built-in whitespace check", () => {
  it("runs the built-in patch-whitespace check on stored patches without a runner image", () => {
    const cleanPatch = [
      "diff --git a/src/math.mjs b/src/math.mjs",
      "--- a/src/math.mjs",
      "+++ b/src/math.mjs",
      "@@ -1,3 +1,4 @@",
      " export function add(a, b) {",
      "+  const total = a + b;",
      "-  return a + b;",
      "+  return total;",
      " }",
      "",
    ].join("\n");
    const passed = runBuiltinPatchWhitespaceCheck(cleanPatch);
    expect(passed.status).toBe("passed");
    expect(passed.exitCode).toBe(0);

    const dirtyPatch = [
      "diff --git a/src/math.mjs b/src/math.mjs",
      "--- a/src/math.mjs",
      "+++ b/src/math.mjs",
      "@@ -1,2 +1,4 @@",
      "+export const trailing = 1;   ",
      "+<<<<<<< HEAD",
      "+export const crlf = 2;\r",
      "",
    ].join("\n");
    const failed = runBuiltinPatchWhitespaceCheck(dirtyPatch);
    expect(failed.status).toBe("failed");
    expect(failed.exitCode).toBe(1);
    expect(failed.output).toContain("src/math.mjs:1: trailing whitespace");
    expect(failed.output).toContain("src/math.mjs:2: merge conflict marker");
    expect(failed.output).toContain("src/math.mjs:3: trailing carriage return (CR)");
  });

  it("refuses repository checks by default when no runner image is configured and never executes on the host", async () => {
    const rootsDir = makeTempDir("rakazo-check-roots-");
    const stateDir = makeTempDir("rakazo-check-state-");
    const { repoPath, head } = createCheckRepo(rootsDir, "disabled-repo");
    const worktreePath = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-1",
      taskId: "task-disabled",
      generation: 1,
      repoPath,
      baseCommit: head,
    });
    const hostMarker = path.join(stateDir, "host-ran.txt");
    await applyWorkspaceFileEdit({
      worktreePath,
      relativePath: "src/check.test.mjs",
      writeScope: ["src/"],
      content: `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(hostMarker)}, "ran");\n`,
    });
    const snapshot = await captureWorkspaceSnapshot({ worktreePath, baseCommit: head });

    try {
      const builtinResult = await runNamedProjectCheck({
        worktreePath,
        baseCommit: head,
        patchText: snapshot.patchText,
        expectedTreeDigest: snapshot.treeDigest,
        checkCommand: BUILTIN_PATCH_WHITESPACE_CHECK,
      });
      expect(builtinResult.status).toBe("passed");

      await expect(
        runNamedProjectCheck({
          worktreePath,
          baseCommit: head,
          patchText: snapshot.patchText,
          expectedTreeDigest: snapshot.treeDigest,
          checkCommand: { name: "test", command: "node", args: ["--test", "src/check.test.mjs"] },
        }),
      ).rejects.toThrow(/RAKAZO_WORKSPACE_CHECK_IMAGE/i);

      await expect(
        runNamedProjectCheck({
          worktreePath,
          baseCommit: head,
          patchText: snapshot.patchText,
          expectedTreeDigest: snapshot.treeDigest,
          checkCommand: { name: "test", command: "node", args: ["--test", "src/check.test.mjs"] },
          checkRunnerImage: "rakazo/does-not-exist-locally:never",
        }),
      ).rejects.toThrow(/auto-pull is disabled/i);

      expect(existsSync(hostMarker)).toBe(false);
    } finally {
      await removeTaskWorktree(repoPath, worktreePath);
    }
  });
});

describeDocker("dev-workspace isolated Docker check runner (rakazo/computer:local)", () => {
  it("runs passing and failing checks inside an isolated container and cleans up on timeout", async () => {
    const rootsDir = makeTempDir("rakazo-docker-roots-");
    const stateDir = makeTempDir("rakazo-docker-state-");
    const { repoPath, head } = createCheckRepo(rootsDir, "docker-repo");
    const worktreePath = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-1",
      taskId: "task-docker",
      generation: 1,
      repoPath,
      baseCommit: head,
    });

    writeFileSync(path.join(worktreePath, "ignored.log"), "ignored content\n", "utf8");
    const originalDbUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://host-secret-must-not-enter-container";

    try {
      const passSnapshot = await captureWorkspaceSnapshot({ worktreePath, baseCommit: head });
      const passResult = await runNamedProjectCheck({
        worktreePath,
        baseCommit: head,
        patchText: passSnapshot.patchText,
        expectedTreeDigest: passSnapshot.treeDigest,
        checkCommand: { name: "test", command: "node", args: ["--test", "src/check.test.mjs"] },
        checkRunnerImage: LOCAL_CHECK_IMAGE,
      });
      expect(passResult.status).toBe("passed");
      expect(passResult.exitCode).toBe(0);
      expect(passResult.output).toContain("isolated sandbox verification");

      await applyWorkspaceFileEdit({
        worktreePath,
        relativePath: "src/math.mjs",
        writeScope: ["src/"],
        content: "export function add(a, b) {\n  return a - b;\n}\n",
      });
      const failSnapshot = await captureWorkspaceSnapshot({ worktreePath, baseCommit: head });
      const failResult = await runNamedProjectCheck({
        worktreePath,
        baseCommit: head,
        patchText: failSnapshot.patchText,
        expectedTreeDigest: failSnapshot.treeDigest,
        checkCommand: { name: "test", command: "node", args: ["--test", "src/check.test.mjs"] },
        checkRunnerImage: LOCAL_CHECK_IMAGE,
      });
      expect(failResult.status).toBe("failed");
      expect(failResult.exitCode).not.toBe(0);

      await applyWorkspaceFileEdit({
        worktreePath,
        relativePath: "src/check.test.mjs",
        writeScope: ["src/"],
        content: "setTimeout(() => {}, 30_000);\n",
      });
      const timeoutSnapshot = await captureWorkspaceSnapshot({ worktreePath, baseCommit: head });
      const timeoutResult = await runNamedProjectCheck({
        worktreePath,
        baseCommit: head,
        patchText: timeoutSnapshot.patchText,
        expectedTreeDigest: timeoutSnapshot.treeDigest,
        checkCommand: { name: "test", command: "node", args: ["src/check.test.mjs"] },
        checkRunnerImage: LOCAL_CHECK_IMAGE,
        timeoutMs: 1_000,
      });
      expect(timeoutResult.status).toBe("interrupted");
      expect(timeoutResult.exitCode).toBeNull();
    } finally {
      if (originalDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDbUrl;
      await removeTaskWorktree(repoPath, worktreePath);
    }
  });
});

describe.skipIf(!hasLocalDockerImage(LINT_IMAGE))("offline Projects lint image", () => {
  it("checks the candidate with pnpm and the saved npm command, and identifies the file with a regression", async () => {
    const repoPath = makeTempDir("rakazo-lint-");
    const { packageManager } = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, "../../../../package.json"), "utf8"),
    );
    writeFileSync(
      path.join(repoPath, "package.json"),
      `${JSON.stringify(
        {
          name: "lint-fixture",
          packageManager,
          scripts: { lint: "biome check ." },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      path.join(repoPath, "biome.json"),
      `${JSON.stringify(
        {
          formatter: { indentStyle: "space", indentWidth: 2 },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      path.join(repoPath, "pnpm-lock.yaml"),
      `lockfileVersion: '9.0'\n#${"x".repeat(1024 * 1024)}`,
    );
    writeFileSync(path.join(repoPath, "value.ts"), 'export const greeting = "hello";\n');
    const { head } = commitFixture(repoPath, [
      "package.json",
      "biome.json",
      "pnpm-lock.yaml",
      "value.ts",
    ]);
    const checks = await detectAuthorizedChecksAtCommit(repoPath, head);
    const lint = checks.find((check) => check.name === "lint")!;
    expect(lint.command).toBe("pnpm");
    const saved = await resolveSavedProjectCheckAtCommit(repoPath, head, {
      name: "lint",
      command: "npm",
      args: ["run", "lint"],
    });
    const worktreePath = await ensureTaskWorktree({
      stateDir: makeTempDir("rakazo-lint-state-"),
      spaceId: "space",
      taskId: "lint",
      generation: 1,
      repoPath,
      baseCommit: head,
    });
    const run = async (checkCommand: typeof lint) => {
      const snapshot = await captureWorkspaceSnapshot({ worktreePath, baseCommit: head });
      return runNamedProjectCheck({
        worktreePath,
        baseCommit: head,
        patchText: snapshot.patchText,
        expectedTreeDigest: snapshot.treeDigest,
        checkCommand,
        checkRunnerImage: LINT_IMAGE,
      });
    };
    try {
      for (const command of [lint, saved]) {
        const result = await run(command);
        expect(result.status, result.output).toBe("passed");
      }
      await applyWorkspaceFileEdit({
        worktreePath,
        relativePath: "value.ts",
        writeScope: ["value.ts"],
        content: "debugger;\nexport const greeting='bad'\n",
      });
      const failed = await run(lint);
      expect(failed.status).toBe("failed");
      expect(failed.output).toContain("value.ts");
    } finally {
      await removeTaskWorktree(repoPath, worktreePath);
    }
  });
});
