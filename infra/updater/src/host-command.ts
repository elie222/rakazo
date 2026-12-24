import type { ExecFileException } from "node:child_process";
import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { truncateOutput } from "./updater-logic.js";

export interface CommandResult {
  ok: boolean;
  exitCode: number | null;
  /** Complete machine-readable stdout, bounded by the child process maxBuffer. */
  stdout: string;
  /** Truncated stdout/stderr for diagnostics and update step logs. */
  output: string;
}

export type UpdaterCommandRunner = (
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; env?: Record<string, string> },
) => Promise<CommandResult>;

const PASSTHROUGH_ENV = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
] as const;

/** Child processes get connectivity and Docker settings, never the application's secret-filled env. */
export function commandEnvironment(
  source: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of PASSTHROUGH_ENV) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  // Root against a checkout the deploy user owns makes git exit 128 with "detected dubious
  // ownership". It is declared here, not in Compose, because this allowlist drops the service
  // environment; it is applied after `overrides` so a caller cannot widen it.
  const deployDir = source.RAKAZO_DEPLOY_DIR?.trim();
  const gitOwnership =
    deployDir === undefined || deployDir === ""
      ? {}
      : {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "safe.directory",
          GIT_CONFIG_VALUE_0: deployDir,
        };
  return {
    ...env,
    ...overrides,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "true",
    CI: "1",
    ...gitOwnership,
  };
}

function directArguments(args: readonly string[]): string[] | undefined {
  if (!Array.isArray(args)) return undefined;
  if (args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) return undefined;
  return [...args];
}

/**
 * git and docker only, each as argv with `shell: false`. A repository URL or a branch reaches
 * git as one argument and reaches Compose not at all, so there is no string a caller can craft
 * that becomes part of a command line, a build argument, or a service definition.
 */
const execute: UpdaterCommandRunner = (command, args, options) => {
  const argv = directArguments(args);
  if ((command !== "git" && command !== "docker") || !argv) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      stdout: "",
      output: "Refusing to run an unexpected program.",
    });
  }
  return new Promise((resolve) => {
    const execOptions = {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      shell: false as const,
      env: commandEnvironment(process.env, options.env),
    };
    const done = (
      error: ExecFileException | null,
      stdout: string | Buffer,
      stderr: string | Buffer,
    ) => {
      const output = truncateOutput(`${stdout}${stderr}`);
      if (!error) {
        resolve({ ok: true, exitCode: 0, stdout: String(stdout), output });
        return;
      }
      const exitCode = typeof error.code === "number" ? error.code : null;
      const timedOut = Boolean(error.killed);
      const signal = error.signal ? String(error.signal) : "killed";
      const reason = timedOut
        ? `Timed out after ${options.timeoutMs}ms (${signal}).`
        : error.message;
      resolve({
        ok: false,
        exitCode,
        stdout: String(stdout),
        output: truncateOutput(output ? `${output}\n${reason}` : reason),
      });
    };
    if (command === "git") execFile("git", argv, execOptions, done);
    else execFile("docker", argv, execOptions, done);
  });
};

// The updater's root overlay shares Docker's backing disk on the Compose host.
// Allow for both image downloads and extraction, then check the remaining
// database reserve before Compose can replace any service.
export function withDiskReserve(
  run: UpdaterCommandRunner,
  freeBytes: () => Promise<number>,
): UpdaterCommandRunner {
  async function check(gib: number): Promise<CommandResult | undefined> {
    let output: string;
    try {
      if ((await freeBytes()) >= gib * 1024 ** 3) return;
      output = `Update deferred. Docker needs at least ${gib} GiB free.`;
    } catch {
      output = "Could not check free disk space for the update.";
    }
    return { ok: false, exitCode: null, stdout: "", output };
  }
  return async (command, args, options) => {
    // composeBase puts option/value pairs before the subcommand. A project
    // named "pull" must not block a cached rollback.
    let index = 0;
    if (args[0] === "compose") {
      index = 1;
      while (args[index]?.startsWith("-")) index += 2;
    }
    const pull = args[index] === "pull";
    const build = args[index] === "up" && args.includes("--build");
    if (command !== "docker" || (!pull && !build)) return run(command, args, options);
    const refusal = await check(10);
    if (refusal) return refusal;
    const result = await run(command, args, options);
    if (!result.ok || !pull) return result;
    return (await check(3)) ?? result;
  };
}

export const runHostCommand = withDiskReserve(execute, async () => {
  const { bavail, bsize } = await statfs("/");
  return bavail * bsize;
});
