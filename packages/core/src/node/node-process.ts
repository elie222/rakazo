import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import type { Readable } from "node:stream";

/**
 * A JavaScript file, or source evaluated like `node -e`, run in its own Node process. An Electron
 * utility process never exits on its own, so a script that finishes calls `process.exit()`.
 */
export interface NodeScript {
  file?: string;
  code?: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  execArgv?: string[];
}

/** What callers use of a child process; Node's and Electron's utility processes both fit. */
export interface NodeProcess extends EventEmitter {
  readonly pid?: number;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  /** Hands the script its one input: on stdin under Node, as a `process.parentPort` message in Electron. */
  writeInput(input: string): void;
}

export type ForkNode = (script: NodeScript) => NodeProcess;

// The packaged desktop app's binary cannot run as Node; its main process installs Electron's
// utility processes here instead.
let current: ForkNode | undefined;

export function setForkNode(fork: ForkNode) {
  current = fork;
}

export function forkNode(script: NodeScript): NodeProcess {
  return (current ?? spawnNode)(script);
}

/** Resolves with the exit code, or `null` when a signal ended the process. */
export function nodeExit(child: NodeProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code: number | null) => resolve(code));
  });
}

const spawnNode: ForkNode = (script) => {
  const child = spawn(
    process.execPath,
    [
      ...(script.execArgv ?? []),
      ...(script.code === undefined ? [script.file!] : ["-e", script.code]),
      ...script.args,
    ],
    {
      cwd: script.cwd,
      // Development and tests may run on Electron's own, unfused binary.
      env: process.versions.electron ? { ...script.env, ELECTRON_RUN_AS_NODE: "1" } : script.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  child.stdin.on("error", () => undefined);
  return Object.assign(child, {
    writeInput: (input: string) => {
      child.stdin.end(input);
    },
  });
};

/** Accept only inherited pipes or local sockets, never a terminal, file or network stream. */
export function privatePipe(fd: number, stream: NodeJS.ReadableStream | NodeJS.WritableStream) {
  const info = fstatSync(fd);
  return info.isFIFO() || (info.isSocket() && stream instanceof Socket && !stream.remoteFamily);
}
