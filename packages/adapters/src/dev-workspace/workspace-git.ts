import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DevCandidateFile, DevFeedbackSide } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import {
  assertNoCredentialsInText,
  assertPathInWriteScope,
  assertSafeGitRef,
  isSensitiveRelativePath,
  normalizeRepoRelativePath,
  redactWorkspaceText,
  resolveContainedPath,
  safeGitArgs,
  safeGitEnv,
} from "./workspace-security.js";

const execFileAsync = promisify(execFile);

const MAX_READ_BYTES = 128_000;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_MATCHES = 80;
const MAX_PATCH_BYTES = 1_500_000;

export interface FileRollbackState {
  absolutePath: string;
  existed: boolean;
  originalBytes?: Buffer;
  originalMode?: number;
  createdDirs: string[];
}

export interface CleanArchiveEntry {
  path: string;
  mode: number;
  oid: string;
}

function lstatIfPresent(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function readRegularFileBytesNoFollow(absolutePath: string, maxBytes?: number): Buffer {
  const fd = openSync(absolutePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile()) {
      throw new ClientError("FORBIDDEN", "Only regular files may be read inside a task workspace.");
    }
    if (maxBytes !== undefined && fileStat.size > maxBytes) {
      throw new ClientError("BAD_REQUEST", "File exceeds the workspace read limit.");
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeRegularFileBytesNoFollow(
  absolutePath: string,
  content: Buffer | string,
  mode = 0o644,
): void {
  const fd = openSync(
    absolutePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW,
    mode,
  );
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

async function execGit(
  repoOrWorktreePath: string,
  args: readonly string[],
  options: {
    timeoutMs?: number;
    extraEnv?: Record<string, string>;
    literalPathspecs?: boolean;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(
    "git",
    safeGitArgs(repoOrWorktreePath, args, { literalPathspecs: options.literalPathspecs }),
    {
      env: safeGitEnv(options.extraEnv),
      timeout: options.timeoutMs ?? 20_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  return { stdout, stderr };
}

function execGitWithStdin(
  repoOrWorktreePath: string,
  args: readonly string[],
  stdinText: string,
  options: { timeoutMs?: number; extraEnv?: Record<string, string> } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", safeGitArgs(repoOrWorktreePath, args), {
      env: safeGitEnv(options.extraEnv),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const timeoutHandle = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`git ${args[0] ?? ""} timed out.`));
    }, options.timeoutMs ?? 15_000);

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
    child.stdin.end(stdinText, "utf8");
  });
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

export function taskStateDirectory(stateDir: string, spaceId: string, taskId: string): string {
  const safeSpace = spaceId.replace(/[^A-Za-z0-9_-]/g, "_");
  const safeTask = taskId.replace(/[^A-Za-z0-9_-]/g, "_");
  return path.resolve(stateDir, safeSpace, safeTask);
}

function taskWorktreeDirectory(
  stateDir: string,
  spaceId: string,
  taskId: string,
  generation: number,
): string {
  return path.join(taskStateDirectory(stateDir, spaceId, taskId), `gen-${generation}`);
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
  if (lstatIfPresent(path.join(worktreePath, ".git"))) {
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
  if (!worktreePath || !lstatIfPresent(worktreePath)) return;
  try {
    await execGit(repoPath, ["worktree", "remove", "--force", worktreePath]);
  } catch {
    rmSync(worktreePath, { recursive: true, force: true });
    await bestEffort("prune git worktrees", execGit(repoPath, ["worktree", "prune"]));
  }
}

async function assertPathNotGitIgnored(
  worktreePath: string,
  normalizedPath: string,
): Promise<void> {
  const result = await execGitWithStdin(
    worktreePath,
    ["check-ignore", "-q", "--stdin", "-z"],
    `${normalizedPath}\0`,
  );
  if (result.exitCode === 0) {
    throw new ClientError(
      "FORBIDDEN",
      `Path "${normalizedPath}" is ignored by Git and cannot be edited or exported.`,
    );
  }
  if (result.exitCode !== 1) {
    throw new Error(`git check-ignore failed for "${normalizedPath}": ${result.stderr.trim()}`);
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
  if (input.worktreePath && lstatIfPresent(input.worktreePath)) {
    const { stdout } = await execGit(
      input.worktreePath,
      [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        ...(normalizedPrefix ? ["--", normalizedPrefix] : []),
      ],
      { literalPathspecs: true },
    );
    return stdout
      .split("\0")
      .filter((entry) => entry.length > 0 && !isSensitiveRelativePath(entry))
      .slice(0, MAX_LIST_ENTRIES);
  }
  const { stdout } = await execGit(
    input.repoPath,
    [
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      input.baseCommit,
      ...(normalizedPrefix ? ["--", normalizedPrefix] : []),
    ],
    { literalPathspecs: true },
  );
  return stdout
    .split("\0")
    .filter((entry) => entry.length > 0 && !isSensitiveRelativePath(entry))
    .slice(0, MAX_LIST_ENTRIES);
}

async function assertRegularCommitBlob(
  repoPath: string,
  baseCommit: string,
  normalizedPath: string,
): Promise<void> {
  const segments = normalizedPath.split("/");
  const prefixes: string[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    prefixes.push(segments.slice(0, index + 1).join("/"));
  }
  const { stdout } = await execGit(repoPath, ["ls-tree", "-z", baseCommit, "--", ...prefixes], {
    literalPathspecs: true,
  });
  const modeByPath = new Map<string, string>();
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const tabIndex = record.indexOf("\t");
    if (tabIndex === -1) continue;
    const mode = record.slice(0, record.indexOf(" "));
    const entryPath = record.slice(tabIndex + 1);
    modeByPath.set(entryPath, mode);
  }
  for (const prefix of prefixes) {
    if (modeByPath.get(prefix) === "120000") {
      throw new ClientError(
        "FORBIDDEN",
        `Symlink traversal is not allowed in task workspaces ("${normalizedPath}").`,
      );
    }
  }
  const leafMode = modeByPath.get(normalizedPath);
  if (!leafMode) {
    throw new ClientError(
      "NOT_FOUND",
      `File "${normalizedPath}" does not exist at pinned commit ${baseCommit.slice(0, 8)}.`,
    );
  }
  if (leafMode === "040000") {
    throw new ClientError("BAD_REQUEST", `Path "${normalizedPath}" is a directory.`);
  }
  if (leafMode !== "100644" && leafMode !== "100755") {
    throw new ClientError("FORBIDDEN", `Path "${normalizedPath}" is not a regular file.`);
  }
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
  if (input.worktreePath && lstatIfPresent(input.worktreePath)) {
    const { absolutePath } = resolveContainedPath(input.worktreePath, normalizedPath, {
      requireExists: true,
    });
    rawContent = readRegularFileBytesNoFollow(absolutePath, MAX_READ_BYTES * 4).toString("utf8");
  } else {
    await assertRegularCommitBlob(input.repoPath, input.baseCommit, normalizedPath);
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

function listMissingParentDirectories(workspaceRoot: string, absolutePath: string): string[] {
  const missingDirs: string[] = [];
  let cursor = path.dirname(absolutePath);
  const canonicalRoot = path.resolve(workspaceRoot);
  while (cursor.length > canonicalRoot.length && cursor.startsWith(`${canonicalRoot}${path.sep}`)) {
    if (lstatIfPresent(cursor)) break;
    missingDirs.push(cursor);
    cursor = path.dirname(cursor);
  }
  return missingDirs;
}

function captureFileRollbackState(worktreePath: string, absolutePath: string): FileRollbackState {
  const existingStat = lstatIfPresent(absolutePath);
  if (existingStat) {
    return {
      absolutePath,
      existed: true,
      originalBytes: readRegularFileBytesNoFollow(absolutePath),
      originalMode: existingStat.mode & 0o777,
      createdDirs: [],
    };
  }
  return {
    absolutePath,
    existed: false,
    createdDirs: listMissingParentDirectories(worktreePath, absolutePath),
  };
}

export function restoreFileRollbackState(rollback: FileRollbackState): void {
  if (rollback.existed && rollback.originalBytes !== undefined) {
    mkdirSync(path.dirname(rollback.absolutePath), { recursive: true });
    writeRegularFileBytesNoFollow(
      rollback.absolutePath,
      rollback.originalBytes,
      rollback.originalMode ?? 0o644,
    );
    return;
  }
  const currentStat = lstatIfPresent(rollback.absolutePath);
  if (currentStat?.isFile()) {
    unlinkSync(rollback.absolutePath);
  }
  for (const dirPath of rollback.createdDirs) {
    const dirStat = lstatIfPresent(dirPath);
    if (!dirStat?.isDirectory()) continue;
    if (readdirSync(dirPath).length === 0) {
      rmdirSync(dirPath);
    }
  }
}

export async function applyWorkspaceFileEdit(input: {
  worktreePath: string;
  relativePath: string;
  writeScope: readonly string[];
  content?: string;
  deleteFile?: boolean;
  extraSecrets?: readonly string[];
}): Promise<{
  normalizedPath: string;
  action: "written" | "deleted";
  rollback: FileRollbackState;
}> {
  const normalizedPath = normalizeRepoRelativePath(input.relativePath);
  assertPathInWriteScope(normalizedPath, input.writeScope);
  const { absolutePath } = resolveContainedPath(input.worktreePath, normalizedPath, {
    requireExists: Boolean(input.deleteFile),
  });
  await assertPathNotGitIgnored(input.worktreePath, normalizedPath);

  if (input.deleteFile) {
    const rollback = captureFileRollbackState(input.worktreePath, absolutePath);
    unlinkSync(absolutePath);
    return { normalizedPath, action: "deleted", rollback };
  }
  if (typeof input.content !== "string") {
    throw new ClientError("BAD_REQUEST", "File content is required when writing a file.");
  }
  assertNoCredentialsInText(input.content, input.extraSecrets);
  const rollback = captureFileRollbackState(input.worktreePath, absolutePath);
  try {
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeRegularFileBytesNoFollow(absolutePath, input.content, rollback.originalMode ?? 0o644);
  } catch (error) {
    restoreFileRollbackState(rollback);
    throw error;
  }
  return { normalizedPath, action: "written", rollback };
}

function parseUnifiedPatchFiles(patchText: string): DevCandidateFile[] {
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

interface BuiltTempIndexSnapshot {
  tempDir: string;
  tempIndex: string;
  treeDigest: string;
  patchText: string;
  changedFiles: DevCandidateFile[];
}

async function buildTempIndexSnapshot(input: {
  worktreePath: string;
  baseCommit: string;
  extraSecrets?: readonly string[];
}): Promise<BuiltTempIndexSnapshot> {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "rakazo-dev-index-"));
  const tempIndex = path.join(tempDir, "index");
  try {
    const extraEnv = { GIT_INDEX_FILE: tempIndex };
    await execGit(input.worktreePath, ["read-tree", input.baseCommit], { extraEnv });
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
      const entryStat = lstatIfPresent(fullPath);
      if (entryStat) {
        await execGit(input.worktreePath, ["add", "-f", "--", relPath], {
          extraEnv,
          literalPathspecs: true,
        });
      } else {
        await execGit(input.worktreePath, ["rm", "--cached", "--ignore-unmatch", "--", relPath], {
          extraEnv,
          literalPathspecs: true,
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
      const entryStat = lstatIfPresent(fullPath);
      if (entryStat?.isFile()) {
        const fileBytes = readRegularFileBytesNoFollow(fullPath);
        const fileHash = createHash("sha256").update(fileBytes).digest("hex");
        hash.update(`present:${relPath}:${fileHash}\n`);
      } else if (entryStat?.isSymbolicLink()) {
        const linkTarget = readlinkSync(fullPath);
        const linkHash = createHash("sha256").update(linkTarget).digest("hex");
        hash.update(`symlink:${relPath}:${linkHash}\n`);
      } else {
        hash.update(`deleted:${relPath}\n`);
      }
    }
    const treeDigest = hash.digest("hex");
    const changedFiles = parseUnifiedPatchFiles(diffStdout);
    return {
      tempDir,
      tempIndex,
      treeDigest,
      patchText: diffStdout,
      changedFiles,
    };
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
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
  const built = await buildTempIndexSnapshot(input);
  try {
    return {
      treeDigest: built.treeDigest,
      patchText: built.patchText,
      changedFiles: built.changedFiles,
    };
  } finally {
    rmSync(built.tempDir, { recursive: true, force: true });
  }
}

export async function prepareCleanCandidateArchiveEntries(input: {
  worktreePath: string;
  baseCommit: string;
  expectedTreeDigest?: string;
  expectedPatchText?: string;
  extraSecrets?: readonly string[];
}): Promise<{
  entries: CleanArchiveEntry[];
  treeDigest: string;
  patchText: string;
  cleanup: () => void;
}> {
  const built = await buildTempIndexSnapshot({
    worktreePath: input.worktreePath,
    baseCommit: input.baseCommit,
    extraSecrets: input.extraSecrets,
  });
  try {
    if (input.expectedTreeDigest !== undefined && built.treeDigest !== input.expectedTreeDigest) {
      throw new ClientError(
        "CONFLICT",
        "Workspace drift detected; cannot run checks against a drifted working tree.",
      );
    }
    if (input.expectedPatchText !== undefined && built.patchText !== input.expectedPatchText) {
      throw new ClientError(
        "CONFLICT",
        "Workspace contents no longer match the recorded candidate export patch.",
      );
    }
    const { stdout } = await execGit(input.worktreePath, ["ls-files", "-s", "-z"], {
      extraEnv: { GIT_INDEX_FILE: built.tempIndex },
    });
    const entries: CleanArchiveEntry[] = [];
    for (const record of stdout.split("\0")) {
      if (!record) continue;
      const tabIndex = record.indexOf("\t");
      if (tabIndex === -1) continue;
      const metaParts = record.slice(0, tabIndex).split(" ");
      const gitMode = metaParts[0];
      const oid = metaParts[1];
      const entryPath = record.slice(tabIndex + 1);
      // Skip symlinks (120000), submodules (160000), sensitive paths, and .git entries.
      if ((gitMode !== "100644" && gitMode !== "100755") || !oid || !entryPath) continue;
      if (isSensitiveRelativePath(entryPath)) continue;
      entries.push({
        path: entryPath,
        mode: gitMode === "100755" ? 0o755 : 0o644,
        oid,
      });
    }
    return {
      entries,
      treeDigest: built.treeDigest,
      patchText: built.patchText,
      cleanup: () => rmSync(built.tempDir, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(built.tempDir, { recursive: true, force: true });
    throw error;
  }
}

export function cleanBaseTreeDigest(baseCommit: string): string {
  return createHash("sha256").update(`base:${baseCommit}\n`).digest("hex");
}

interface ParsedDiffLine {
  side: DevFeedbackSide;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

function parseFilePatchLines(filePatch: string): ParsedDiffLine[] {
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
