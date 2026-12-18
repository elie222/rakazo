import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DevCandidateFile, DevFeedbackSide } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  assertNoCredentialsInText,
  assertPathInWriteScope,
  assertSafeGitRef,
  isSensitiveRelativePath,
  normalizeRepoRelativePath,
  redactWorkspaceText,
  resolveContainedPath,
} from "./workspace-security.js";

const execFileAsync = promisify(execFile);

const MAX_READ_BYTES = 128_000;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_MATCHES = 80;
const MAX_PATCH_BYTES = 1_500_000;

function gitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: os.tmpdir(),
    LANG: "C.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    ...(extra ?? {}),
  };
}

export async function execGit(
  repoOrWorktreePath: string,
  args: readonly string[],
  options: { timeoutMs?: number; extraEnv?: Record<string, string> } = {},
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync("git", ["-C", repoOrWorktreePath, ...args], {
    env: gitEnv(options.extraEnv),
    timeout: options.timeoutMs ?? 20_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout, stderr };
}

export async function resolveBaseCommit(repoPath: string, baseRef: string): Promise<string> {
  const safeRef = assertSafeGitRef(baseRef);
  try {
    const { stdout } = await execGit(repoPath, ["rev-parse", "--verify", `${safeRef}^{commit}`]);
    const commit = stdout.trim();
    if (!/^[0-9a-f]{40}$/i.test(commit)) {
      throw new ClientError("BAD_REQUEST", `Reference "${safeRef}" did not resolve to a commit.`);
    }
    return commit;
  } catch (error) {
    if (error instanceof ClientError) throw error;
    throw new ClientError("BAD_REQUEST", `Could not resolve Git base reference "${safeRef}".`);
  }
}

export function taskWorktreeDirectory(
  stateDir: string,
  spaceId: string,
  taskId: string,
  generation: number,
): string {
  const safeSpace = spaceId.replace(/[^A-Za-z0-9_-]/g, "_");
  const safeTask = taskId.replace(/[^A-Za-z0-9_-]/g, "_");
  return path.resolve(stateDir, safeSpace, safeTask, `gen-${generation}`);
}

export async function ensureTaskWorktree(input: {
  stateDir: string;
  spaceId: string;
  taskId: string;
  generation: number;
  repoPath: string;
  baseCommit: string;
}): Promise<string> {
  const worktreePath = taskWorktreeDirectory(
    input.stateDir,
    input.spaceId,
    input.taskId,
    input.generation,
  );
  if (existsSync(path.join(worktreePath, ".git"))) {
    const { stdout } = await execGit(worktreePath, ["rev-parse", "HEAD"]);
    if (stdout.trim() === input.baseCommit) {
      return worktreePath;
    }
    throw new ClientError(
      "CONFLICT",
      "Task workspace HEAD does not match the pinned base commit. Reconcile or reset the workspace.",
    );
  }
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  await execGit(input.repoPath, ["worktree", "add", "--detach", worktreePath, input.baseCommit]);
  return worktreePath;
}

export async function removeTaskWorktree(repoPath: string, worktreePath: string): Promise<void> {
  if (!worktreePath || !existsSync(worktreePath)) return;
  try {
    await execGit(repoPath, ["worktree", "remove", "--force", worktreePath]);
  } catch {
    rmSync(worktreePath, { recursive: true, force: true });
    await execGit(repoPath, ["worktree", "prune"]).catch(() => undefined);
  }
}

export async function listWorkspaceFiles(input: {
  repoPath: string;
  worktreePath?: string | null;
  baseCommit: string;
  prefix?: string;
}): Promise<string[]> {
  const normalizedPrefix = input.prefix?.trim()
    ? normalizeRepoRelativePath(input.prefix.trim())
    : "";
  if (input.worktreePath && existsSync(input.worktreePath)) {
    const { stdout } = await execGit(input.worktreePath, [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      ...(normalizedPrefix ? ["--", normalizedPrefix] : []),
    ]);
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !isSensitiveRelativePath(line))
      .slice(0, MAX_LIST_ENTRIES);
  }
  const { stdout } = await execGit(input.repoPath, [
    "ls-tree",
    "-r",
    "--name-only",
    input.baseCommit,
    ...(normalizedPrefix ? ["--", normalizedPrefix] : []),
  ]);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !isSensitiveRelativePath(line))
    .slice(0, MAX_LIST_ENTRIES);
}

export async function readWorkspaceFile(input: {
  repoPath: string;
  worktreePath?: string | null;
  baseCommit: string;
  relativePath: string;
  startLine?: number;
  endLine?: number;
  extraSecrets?: readonly string[];
}): Promise<{ path: string; content: string; totalLines: number; truncated: boolean }> {
  const normalizedPath = normalizeRepoRelativePath(input.relativePath);
  let rawContent: string;
  if (input.worktreePath && existsSync(input.worktreePath)) {
    const { absolutePath } = resolveContainedPath(input.worktreePath, normalizedPath, {
      requireExists: true,
    });
    const stat = statSync(absolutePath);
    if (stat.size > MAX_READ_BYTES * 4) {
      throw new ClientError(
        "BAD_REQUEST",
        `File "${normalizedPath}" exceeds the workspace read limit.`,
      );
    }
    rawContent = readFileSync(absolutePath, "utf8");
  } else {
    try {
      const { stdout } = await execGit(input.repoPath, [
        "show",
        `${input.baseCommit}:${normalizedPath}`,
      ]);
      rawContent = stdout;
    } catch {
      throw new ClientError(
        "NOT_FOUND",
        `File "${normalizedPath}" does not exist at pinned commit ${input.baseCommit.slice(0, 8)}.`,
      );
    }
  }
  const safeContent = redactWorkspaceText(rawContent, input.extraSecrets);
  const lines = safeContent.split("\n");
  const from = Math.max(1, input.startLine ?? 1);
  const to = Math.min(lines.length, input.endLine ?? lines.length);
  const sliced = lines.slice(from - 1, to).join("\n");
  const truncated = Buffer.byteLength(sliced, "utf8") > MAX_READ_BYTES;
  const bounded = truncated ? sliced.slice(0, MAX_READ_BYTES) : sliced;
  return {
    path: normalizedPath,
    content: bounded,
    totalLines: lines.length,
    truncated,
  };
}

export async function searchWorkspaceFiles(input: {
  repoPath: string;
  worktreePath?: string | null;
  baseCommit: string;
  query: string;
  prefix?: string;
  extraSecrets?: readonly string[];
}): Promise<Array<{ path: string; line: number; text: string }>> {
  const needle = input.query.trim();
  if (!needle) return [];
  const files = await listWorkspaceFiles({
    repoPath: input.repoPath,
    worktreePath: input.worktreePath,
    baseCommit: input.baseCommit,
    prefix: input.prefix,
  });
  const loweredNeedle = needle.toLowerCase();
  const matches: Array<{ path: string; line: number; text: string }> = [];
  for (const filePath of files) {
    if (matches.length >= MAX_SEARCH_MATCHES) break;
    let fileText: string;
    try {
      const read = await readWorkspaceFile({
        repoPath: input.repoPath,
        worktreePath: input.worktreePath,
        baseCommit: input.baseCommit,
        relativePath: filePath,
        extraSecrets: input.extraSecrets,
      });
      fileText = read.content;
    } catch {
      continue;
    }
    const lines = fileText.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const lineText = lines[index] ?? "";
      if (lineText.toLowerCase().includes(loweredNeedle)) {
        matches.push({ path: filePath, line: index + 1, text: lineText.slice(0, 300) });
        if (matches.length >= MAX_SEARCH_MATCHES) break;
      }
    }
  }
  return matches;
}

export function applyWorkspaceFileEdit(input: {
  worktreePath: string;
  relativePath: string;
  writeScope: readonly string[];
  content?: string;
  deleteFile?: boolean;
  extraSecrets?: readonly string[];
}): { normalizedPath: string; action: "written" | "deleted" } {
  const normalizedPath = normalizeRepoRelativePath(input.relativePath);
  assertPathInWriteScope(normalizedPath, input.writeScope);
  if (input.deleteFile) {
    const { absolutePath } = resolveContainedPath(input.worktreePath, normalizedPath, {
      requireExists: true,
    });
    unlinkSync(absolutePath);
    return { normalizedPath, action: "deleted" };
  }
  if (typeof input.content !== "string") {
    throw new ClientError("BAD_REQUEST", "File content is required when writing a file.");
  }
  assertNoCredentialsInText(input.content, input.extraSecrets);
  const { absolutePath } = resolveContainedPath(input.worktreePath, normalizedPath);
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, input.content, "utf8");
  return { normalizedPath, action: "written" };
}

export function parseUnifiedPatchFiles(patchText: string): DevCandidateFile[] {
  if (!patchText.trim()) return [];
  const sections = patchText.split(/^diff --git /m).filter(Boolean);
  const files: DevCandidateFile[] = [];
  for (const section of sections) {
    const fullPatch = `diff --git ${section}`;
    const lines = fullPatch.split("\n");
    const header = lines[0] ?? "";
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(header);
    if (!match) continue;
    const oldPath = match[1]!;
    const newPath = match[2]!;
    let status: DevCandidateFile["status"] = "modified";
    if (lines.some((line) => line.startsWith("new file mode "))) status = "added";
    else if (lines.some((line) => line.startsWith("deleted file mode "))) status = "deleted";
    else if (lines.some((line) => line.startsWith("rename from "))) status = "renamed";
    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.startsWith("+") && !line.startsWith("+++ ")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("--- ")) deletions += 1;
    }
    files.push({
      path: newPath,
      ...(status === "renamed" ? { oldPath } : {}),
      status,
      additions,
      deletions,
      patch: fullPatch.endsWith("\n") ? fullPatch : `${fullPatch}\n`,
    });
  }
  return files;
}

export async function captureWorkspaceSnapshot(input: {
  worktreePath: string;
  baseCommit: string;
  extraSecrets?: readonly string[];
}): Promise<{
  treeDigest: string;
  patchText: string;
  changedFiles: DevCandidateFile[];
}> {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "rakazo-dev-index-"));
  const tempIndex = path.join(tempDir, "index");
  try {
    const extraEnv = { GIT_INDEX_FILE: tempIndex };
    await execGit(input.worktreePath, ["read-tree", input.baseCommit], { extraEnv });
    // Stage tracked changes + untracked non-ignored files into the disposable index only.
    const { stdout: statusOutput } = await execGit(
      input.worktreePath,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { extraEnv },
    );
    const changedPaths = new Set<string>();
    const rawEntries = statusOutput.split("\0").filter(Boolean);
    for (let index = 0; index < rawEntries.length; index += 1) {
      const entry = rawEntries[index]!;
      const statusCode = entry.slice(0, 2);
      const entryPath = entry.slice(3);
      if (statusCode.startsWith("R") || statusCode.startsWith("C")) {
        index += 1;
      }
      if (!entryPath || isSensitiveRelativePath(entryPath)) continue;
      changedPaths.add(entryPath);
    }
    for (const relPath of [...changedPaths].sort()) {
      const fullPath = path.join(input.worktreePath, relPath);
      if (existsSync(fullPath)) {
        await execGit(input.worktreePath, ["add", "-f", "--", relPath], { extraEnv });
      } else {
        await execGit(input.worktreePath, ["rm", "--cached", "--ignore-unmatch", "--", relPath], {
          extraEnv,
        });
      }
    }
    const { stdout: diffStdout } = await execGit(
      input.worktreePath,
      ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--unified=3", input.baseCommit],
      { extraEnv },
    );
    if (Buffer.byteLength(diffStdout, "utf8") > MAX_PATCH_BYTES) {
      throw new ClientError(
        "BAD_REQUEST",
        "Workspace diff exceeds the maximum supported candidate patch size.",
      );
    }
    assertNoCredentialsInText(diffStdout, input.extraSecrets);
    const hash = createHash("sha256");
    hash.update(`base:${input.baseCommit}\n`);
    for (const relPath of [...changedPaths].sort()) {
      const fullPath = path.join(input.worktreePath, relPath);
      if (existsSync(fullPath) && statSync(fullPath).isFile()) {
        const fileHash = createHash("sha256").update(readFileSync(fullPath)).digest("hex");
        hash.update(`present:${relPath}:${fileHash}\n`);
      } else {
        hash.update(`deleted:${relPath}\n`);
      }
    }
    const treeDigest = hash.digest("hex");
    const changedFiles = parseUnifiedPatchFiles(diffStdout);
    return {
      treeDigest,
      patchText: diffStdout,
      changedFiles,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function cleanBaseTreeDigest(baseCommit: string): string {
  return createHash("sha256").update(`base:${baseCommit}\n`).digest("hex");
}

export interface ParsedDiffLine {
  side: DevFeedbackSide;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export function parseFilePatchLines(filePatch: string): ParsedDiffLine[] {
  const lines = filePatch.split("\n");
  const result: ParsedDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number.parseInt(hunk[1]!, 10);
      newLine = Number.parseInt(hunk[2]!, 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      result.push({ side: "add", oldLine: null, newLine, text: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith("-")) {
      result.push({ side: "del", oldLine, newLine: null, text: line.slice(1) });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      result.push({ side: "context", oldLine, newLine, text: line.slice(1) });
      oldLine += 1;
      newLine += 1;
    }
  }
  return result;
}

export function verifyLineFeedbackAnchor(input: {
  changedFiles: readonly DevCandidateFile[];
  path: string;
  side: DevFeedbackSide;
  lineStart: number;
  lineEnd: number;
  selectedText: string;
}): void {
  if (input.lineEnd < input.lineStart) {
    throw new ClientError("BAD_REQUEST", "Feedback end line cannot precede start line.");
  }
  const normalizedPath = normalizeRepoRelativePath(input.path);
  const file = input.changedFiles.find((entry) => entry.path === normalizedPath);
  if (!file) {
    throw new ClientError(
      "CONFLICT",
      `File "${normalizedPath}" is not part of the active candidate diff.`,
    );
  }
  const parsedLines = parseFilePatchLines(file.patch);
  const matched = parsedLines.filter((entry) => {
    if (entry.side !== input.side) return false;
    const lineNumber = input.side === "del" ? entry.oldLine : entry.newLine;
    return lineNumber !== null && lineNumber >= input.lineStart && lineNumber <= input.lineEnd;
  });
  if (matched.length === 0) {
    throw new ClientError(
      "CONFLICT",
      `Lines ${input.lineStart}-${input.lineEnd} (${input.side}) do not exist in candidate diff for "${normalizedPath}".`,
    );
  }
  const actualText = matched.map((entry) => entry.text).join("\n");
  if (!actualText.includes(input.selectedText.trim())) {
    throw new ClientError(
      "CONFLICT",
      `Selected text no longer matches candidate lines ${input.lineStart}-${input.lineEnd} in "${normalizedPath}".`,
    );
  }
}

export function hasUntrackedWorkspaceEntries(worktreePath: string): boolean {
  if (!existsSync(worktreePath)) return false;
  return readdirSync(worktreePath).length > 0;
}
