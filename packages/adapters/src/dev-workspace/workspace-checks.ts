import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import { promisify } from "node:util";
import type { ProjectCheckCommand } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { CleanArchiveEntry } from "./workspace-git.js";
import { prepareCleanCandidateArchiveEntries } from "./workspace-git.js";
import {
  BUILTIN_PATCH_WHITESPACE_CHECK_NAME,
  isBuiltinPatchWhitespaceCheck,
  redactWorkspaceText,
  safeGitArgs,
  safeGitEnv,
  validateProjectCheckCommand,
} from "./workspace-security.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_CHECK_TIMEOUT_MS = 60_000;
const MAX_CHECK_OUTPUT_CHARS = 64_000;
const MAX_CAPTURED_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const TAR_BLOCK_BYTES = 512;
const DOCKER_IMAGE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/;
const CONFLICT_MARKER_PATTERN = /^(<{7}(?:\s|$)|={7}$|>{7}(?:\s|$))/;

export interface CheckRunResult {
  status: "passed" | "failed" | "interrupted";
  exitCode: number | null;
  output: string;
  commandSummary: string;
  startedAt: Date;
  finishedAt: Date;
}

function sanitizedDockerClientEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
  };
  for (const key of ["HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "XDG_RUNTIME_DIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function normalizeCheckRunnerImage(rawImage: string | undefined): string | undefined {
  const trimmed = rawImage?.trim();
  if (!trimmed) return undefined;
  if (!DOCKER_IMAGE_REF_PATTERN.test(trimmed)) {
    throw new ClientError(
      "BAD_REQUEST",
      `Configured RAKAZO_WORKSPACE_CHECK_IMAGE "${trimmed}" is not a valid Docker image reference.`,
    );
  }
  return trimmed;
}

export async function assertCheckRunnerReady(
  checkCommand: ProjectCheckCommand,
  checkRunnerImage?: string,
): Promise<void> {
  const validated = validateProjectCheckCommand(checkCommand);
  if (isBuiltinPatchWhitespaceCheck(validated)) return;
  const image = normalizeCheckRunnerImage(checkRunnerImage);
  if (!image) {
    throw new ClientError(
      "SERVICE_UNAVAILABLE",
      `Isolated repository check execution is disabled. Set RAKAZO_WORKSPACE_CHECK_IMAGE to a local Docker image, or run the built-in "${BUILTIN_PATCH_WHITESPACE_CHECK_NAME}" check.`,
    );
  }
  try {
    await execFileAsync("docker", ["image", "inspect", "--format", "{{.Id}}", image], {
      env: sanitizedDockerClientEnv(),
      timeout: 5_000,
    });
  } catch {
    throw new ClientError(
      "SERVICE_UNAVAILABLE",
      `Local Docker image "${image}" is unavailable for isolated checks (auto-pull is disabled). Build or load the image locally, or run the built-in "${BUILTIN_PATCH_WHITESPACE_CHECK_NAME}" check.`,
    );
  }
}

export function runBuiltinPatchWhitespaceCheck(patchText: string): CheckRunResult {
  const startedAt = new Date();
  const issues: string[] = [];
  let currentFile = "";
  let currentNewLine = 0;
  let inHunk = false;
  let addedLinesChecked = 0;
  const inspectedFiles = new Set<string>();

  for (const line of patchText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      currentFile = match?.[2] ?? "";
      inHunk = false;
      continue;
    }
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice("+++ b/".length);
      continue;
    }
    const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunkMatch) {
      currentNewLine = Number.parseInt(hunkMatch[1]!, 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      const addedText = line.slice(1);
      addedLinesChecked += 1;
      if (currentFile) inspectedFiles.add(currentFile);
      const location = `${currentFile || "<patch>"}:${currentNewLine}`;
      if (addedText.endsWith("\r")) {
        issues.push(`${location}: trailing carriage return (CR)`);
      }
      const withoutCr = addedText.endsWith("\r") ? addedText.slice(0, -1) : addedText;
      if (/[ \t]+$/.test(withoutCr)) {
        issues.push(`${location}: trailing whitespace`);
      }
      if (CONFLICT_MARKER_PATTERN.test(withoutCr)) {
        issues.push(`${location}: merge conflict marker`);
      }
      currentNewLine += 1;
    } else if (line.startsWith(" ")) {
      currentNewLine += 1;
    }
  }

  const finishedAt = new Date();
  if (issues.length === 0) {
    const output =
      addedLinesChecked === 0
        ? "Patch whitespace check passed (empty patch)."
        : `Patch whitespace check passed (${addedLinesChecked} added lines checked across ${inspectedFiles.size} file(s)).`;
    return {
      status: "passed",
      exitCode: 0,
      output,
      commandSummary: `builtin ${BUILTIN_PATCH_WHITESPACE_CHECK_NAME}`,
      startedAt,
      finishedAt,
    };
  }
  const preview = issues.slice(0, 50).join("\n");
  const remainder = issues.length > 50 ? `\n... and ${issues.length - 50} more issue(s)` : "";
  return {
    status: "failed",
    exitCode: 1,
    output: `Patch whitespace check found ${issues.length} issue(s):\n${preview}${remainder}`,
    commandSummary: `builtin ${BUILTIN_PATCH_WHITESPACE_CHECK_NAME}`,
    startedAt,
    finishedAt,
  };
}

function buildTarHeaderBlock(
  entryName: string,
  size: number,
  mode: number,
  typeFlag: "0" | "L",
): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_BYTES, 0);
  const nameBytes = Buffer.from(entryName, "utf8");
  nameBytes.copy(header, 0, 0, Math.min(nameBytes.length, 100));
  header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");

  let checksum = 0;
  for (let index = 0; index < TAR_BLOCK_BYTES; index += 1) {
    checksum += header[index]!;
  }
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function padToTarBlock(byteLength: number): Buffer {
  const remainder = byteLength % TAR_BLOCK_BYTES;
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(TAR_BLOCK_BYTES - remainder, 0);
}

async function writeChunkWithBackpressure(stream: Writable, chunk: Buffer): Promise<void> {
  if (chunk.length === 0 || stream.destroyed || stream.writableEnded) return;
  if (stream.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      stream.off("drain", onDrain);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
}

async function writeTarFileEntry(
  stream: Writable,
  entryPath: string,
  mode: number,
  content: Buffer,
): Promise<void> {
  const pathBytes = Buffer.from(entryPath, "utf8");
  if (pathBytes.length > 100) {
    const longPathPayload = Buffer.concat([pathBytes, Buffer.from([0])]);
    await writeChunkWithBackpressure(
      stream,
      buildTarHeaderBlock("././@LongLink", longPathPayload.length, 0o644, "L"),
    );
    await writeChunkWithBackpressure(stream, longPathPayload);
    await writeChunkWithBackpressure(stream, padToTarBlock(longPathPayload.length));
  }
  await writeChunkWithBackpressure(
    stream,
    buildTarHeaderBlock(entryPath, content.length, mode, "0"),
  );
  await writeChunkWithBackpressure(stream, content);
  await writeChunkWithBackpressure(stream, padToTarBlock(content.length));
}

async function streamCandidateTarFromGitObjects(
  worktreePath: string,
  entries: readonly CleanArchiveEntry[],
  targetStdin: Writable,
  shouldStop: () => boolean,
): Promise<void> {
  if (entries.length === 0) {
    await writeChunkWithBackpressure(targetStdin, Buffer.alloc(TAR_BLOCK_BYTES * 2, 0));
    targetStdin.end();
    return;
  }

  const catFile = spawn("git", safeGitArgs(worktreePath, ["cat-file", "--batch"]), {
    env: safeGitEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });

  let totalBytes = 0;
  let buffered: Buffer = Buffer.alloc(0);
  let entryIndex = 0;
  let expectedBlobBytes: number | null = null;
  let stderrText = "";

  catFile.stderr.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString("utf8");
  });

  const processStream = async () => {
    for await (const chunk of catFile.stdout as AsyncIterable<Buffer>) {
      if (shouldStop() || targetStdin.destroyed) {
        catFile.kill("SIGKILL");
        return;
      }
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);

      while (entryIndex < entries.length) {
        if (expectedBlobBytes === null) {
          const newlineIndex = buffered.indexOf(0x0a);
          if (newlineIndex === -1) break;
          const headerLine = buffered.subarray(0, newlineIndex).toString("utf8");
          buffered = buffered.subarray(newlineIndex + 1);
          const parts = headerLine.split(" ");
          if (parts.length < 3 || parts[1] !== "blob") {
            throw new Error(`Unexpected git cat-file header: ${headerLine}`);
          }
          expectedBlobBytes = Number.parseInt(parts[2]!, 10);
          totalBytes += expectedBlobBytes;
          if (totalBytes > MAX_ARCHIVE_BYTES) {
            throw new ClientError(
              "BAD_REQUEST",
              "Candidate workspace exceeds the isolated check archive transfer limit.",
            );
          }
        }
        if (buffered.length < expectedBlobBytes + 1) break;
        const blobBytes = buffered.subarray(0, expectedBlobBytes);
        buffered = buffered.subarray(expectedBlobBytes + 1);
        const entry = entries[entryIndex]!;
        entryIndex += 1;
        expectedBlobBytes = null;
        await writeTarFileEntry(targetStdin, entry.path, entry.mode, blobBytes);
      }
    }
  };

  try {
    catFile.stdin.end(`${entries.map((entry) => entry.oid).join("\n")}\n`, "utf8");
    const exitPromise = new Promise<number | null>((resolve, reject) => {
      catFile.once("error", reject);
      catFile.once("close", (code) => resolve(code));
    });
    await processStream();
    const exitCode = await exitPromise;
    if (!shouldStop() && !targetStdin.destroyed) {
      if (exitCode !== 0) {
        throw new Error(`git cat-file exited with code ${exitCode}: ${stderrText.trim()}`);
      }
      if (entryIndex !== entries.length) {
        throw new Error(
          `Incomplete candidate archive stream (${entryIndex}/${entries.length} files read).`,
        );
      }
      await writeChunkWithBackpressure(targetStdin, Buffer.alloc(TAR_BLOCK_BYTES * 2, 0));
      targetStdin.end();
    }
  } finally {
    if (!catFile.killed) catFile.kill("SIGKILL");
  }
}

async function forceRemoveContainer(containerName: string): Promise<void> {
  await bestEffort(
    `remove check container ${containerName}`,
    execFileAsync("docker", ["rm", "-f", containerName], {
      env: sanitizedDockerClientEnv(),
      timeout: 10_000,
    }),
  );
}

export async function runNamedProjectCheck(input: {
  worktreePath: string;
  baseCommit: string;
  patchText: string;
  expectedTreeDigest?: string;
  checkCommand: ProjectCheckCommand;
  checkRunnerImage?: string;
  extraSecrets?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CheckRunResult> {
  const validated = validateProjectCheckCommand(input.checkCommand);
  if (isBuiltinPatchWhitespaceCheck(validated)) {
    return runBuiltinPatchWhitespaceCheck(input.patchText);
  }

  await assertCheckRunnerReady(validated, input.checkRunnerImage);
  const image = normalizeCheckRunnerImage(input.checkRunnerImage)!;
  const archiveSource = await prepareCleanCandidateArchiveEntries({
    worktreePath: input.worktreePath,
    baseCommit: input.baseCommit,
    expectedTreeDigest: input.expectedTreeDigest,
    expectedPatchText: input.patchText,
    extraSecrets: input.extraSecrets,
  });

  const commandSummary = [validated.command, ...validated.args].join(" ");
  const containerName = `rakazo-dev-check-${randomUUID().slice(0, 12)}`;
  const timeoutMs = input.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const startedAt = new Date();
  let interrupted = false;
  let needsForceCleanup = false;

  const dockerArgs = [
    "run",
    "--pull=never",
    "--rm",
    "-i",
    "--name",
    containerName,
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--pids-limit=128",
    "--memory=512m",
    "--memory-swap=512m",
    "--cpus=1",
    "--ipc=none",
    "--user=65534:65534",
    "--tmpfs",
    "/work:rw,nosuid,nodev,mode=1777,size=256m",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,mode=1777,size=128m",
    "-e",
    "HOME=/tmp",
    "-e",
    "TMPDIR=/tmp",
    "-e",
    "TEMP=/tmp",
    "-e",
    "TMP=/tmp",
    "-e",
    "LANG=C.UTF-8",
    "-e",
    "CI=true",
    "-e",
    "NODE_ENV=test",
    "-e",
    "LD_PRELOAD=",
    "--entrypoint",
    "/bin/sh",
    image,
    "-c",
    'set -eu; sub="$1"; shift; tar -xf - -C /work; if [ -n "$sub" ]; then cd "/work/$sub"; else cd /work; fi; exec "$@"',
    "--",
    validated.cwd ?? "",
    validated.command,
    ...validated.args,
  ];

  try {
    const dockerChild = spawn("docker", dockerArgs, {
      env: sanitizedDockerClientEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let capturedBytes = 0;

    const appendChunk = (target: Buffer[], chunk: Buffer) => {
      if (capturedBytes >= MAX_CAPTURED_OUTPUT_BYTES) return;
      const remaining = MAX_CAPTURED_OUTPUT_BYTES - capturedBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      target.push(slice);
      capturedBytes += slice.length;
    };

    dockerChild.stdout.on("data", (chunk: Buffer) => appendChunk(stdoutChunks, chunk));
    dockerChild.stderr.on("data", (chunk: Buffer) => appendChunk(stderrChunks, chunk));
    dockerChild.stdin.on("error", () => undefined);

    const stopContainer = () => {
      interrupted = true;
      needsForceCleanup = true;
      if (!dockerChild.killed) dockerChild.kill("SIGKILL");
      void forceRemoveContainer(containerName);
    };

    const timeoutHandle = setTimeout(stopContainer, timeoutMs);
    const onAbort = () => stopContainer();
    if (input.signal?.aborted) {
      stopContainer();
    } else {
      input.signal?.addEventListener("abort", onAbort, { once: true });
    }

    const exitPromise = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      error?: Error;
    }>((resolve) => {
      dockerChild.once("error", (error) => resolve({ code: null, signal: null, error }));
      dockerChild.once("close", (code, signal) => resolve({ code, signal }));
    });

    let streamError: unknown = null;
    try {
      await streamCandidateTarFromGitObjects(
        input.worktreePath,
        archiveSource.entries,
        dockerChild.stdin,
        () => interrupted || Boolean(input.signal?.aborted),
      );
    } catch (error) {
      streamError = error;
      needsForceCleanup = true;
      if (!dockerChild.killed) dockerChild.kill("SIGKILL");
    }

    const exitResult = await exitPromise;
    clearTimeout(timeoutHandle);
    input.signal?.removeEventListener("abort", onAbort);

    if (needsForceCleanup || exitResult.error || exitResult.signal) {
      await forceRemoveContainer(containerName);
    }

    if (streamError instanceof ClientError) {
      throw streamError;
    }

    const finishedAt = new Date();
    const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
    const stderrText = Buffer.concat(stderrChunks).toString("utf8");
    const combined = [stdoutText, stderrText].filter(Boolean).join("\n").trim();
    const redacted = redactWorkspaceText(combined, input.extraSecrets);
    const output =
      redacted.length > MAX_CHECK_OUTPUT_CHARS
        ? `${redacted.slice(0, MAX_CHECK_OUTPUT_CHARS)}\n[output truncated]`
        : redacted;

    if (interrupted || input.signal?.aborted || exitResult.signal) {
      return {
        status: "interrupted",
        exitCode: null,
        output: output || "Isolated check timed out or was aborted.",
        commandSummary,
        startedAt,
        finishedAt,
      };
    }

    if (exitResult.error) {
      return {
        status: "interrupted",
        exitCode: null,
        output: output || redactWorkspaceText(exitResult.error.message, input.extraSecrets),
        commandSummary,
        startedAt,
        finishedAt,
      };
    }

    if (exitResult.code === 0) {
      return {
        status: "passed",
        exitCode: 0,
        output,
        commandSummary,
        startedAt,
        finishedAt,
      };
    }

    return {
      status: "failed",
      exitCode: exitResult.code,
      output: output || `Isolated check exited with status ${exitResult.code ?? "unknown"}.`,
      commandSummary,
      startedAt,
      finishedAt,
    };
  } finally {
    archiveSource.cleanup();
  }
}
