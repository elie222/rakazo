import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProjectCheckCommand } from "@rakazo/contracts";
import {
  redactWorkspaceText,
  resolveContainedPath,
  validateProjectCheckCommand,
} from "./workspace-security.js";

const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
const MAX_CHECK_OUTPUT_CHARS = 64_000;

function sanitizedCheckEnv(tempHome: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: tempHome,
    TMPDIR: tempHome,
    TEMP: tempHome,
    TMP: tempHome,
    LANG: "C.UTF-8",
    CI: "true",
    NODE_ENV: "test",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

export interface CheckRunResult {
  status: "passed" | "failed" | "interrupted";
  exitCode: number | null;
  output: string;
  commandSummary: string;
  startedAt: Date;
  finishedAt: Date;
}

export async function runNamedProjectCheck(input: {
  worktreePath: string;
  checkCommand: ProjectCheckCommand;
  extraSecrets?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CheckRunResult> {
  const validated = validateProjectCheckCommand(input.checkCommand);
  const cwd = validated.cwd
    ? resolveContainedPath(input.worktreePath, validated.cwd, {
        allowDirectory: true,
        requireExists: true,
      }).absolutePath
    : input.worktreePath;
  const commandSummary = [validated.command, ...validated.args].join(" ");
  const tempHome = mkdtempSync(path.join(os.tmpdir(), "rakazo-dev-check-"));
  const startedAt = new Date();
  try {
    return await new Promise<CheckRunResult>((resolve) => {
      execFile(
        validated.command,
        validated.args,
        {
          cwd,
          env: sanitizedCheckEnv(tempHome),
          timeout: input.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
          signal: input.signal,
        },
        (error, stdout, stderr) => {
          const finishedAt = new Date();
          const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
          const redacted = redactWorkspaceText(combined, input.extraSecrets);
          const output =
            redacted.length > MAX_CHECK_OUTPUT_CHARS
              ? `${redacted.slice(0, MAX_CHECK_OUTPUT_CHARS)}\n[output truncated]`
              : redacted;
          if (!error) {
            resolve({
              status: "passed",
              exitCode: 0,
              output,
              commandSummary,
              startedAt,
              finishedAt,
            });
            return;
          }
          const killedOrAborted = Boolean(
            error.killed || error.code === "ABORT_ERR" || input.signal?.aborted,
          );
          const errorStatus = (error as unknown as { status?: unknown }).status;
          const numericExit =
            typeof error.code === "number"
              ? error.code
              : typeof errorStatus === "number"
                ? errorStatus
                : null;
          resolve({
            status: killedOrAborted ? "interrupted" : "failed",
            exitCode: numericExit,
            output: output || redactWorkspaceText(error.message, input.extraSecrets),
            commandSummary,
            startedAt,
            finishedAt,
          });
        },
      );
    });
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
}
