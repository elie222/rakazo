import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ForkNode, NodeProcess } from "@rakazo/core/node/node-process";
import type { UtilityProcess } from "electron";
import { utilityProcess } from "electron";

const NODE_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "node-script.cjs");
/** Electron may never end the output of a process that exits at once. */
const OUTPUT_AFTER_EXIT_MS = 500;

/** Runs Node scripts in Electron utility processes: the packaged app's binary cannot run as Node. */
export const forkUtility: ForkNode = (script) => {
  const env = Object.fromEntries(
    Object.entries(script.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const child = utilityProcess.fork(
    script.code === undefined ? script.file! : NODE_SCRIPT,
    script.code === undefined ? script.args : [script.code, ...script.args],
    { cwd: script.cwd, env, execArgv: script.execArgv ?? [], stdio: "pipe" },
  );
  return new UtilityNodeProcess(child);
};

class UtilityNodeProcess extends EventEmitter implements NodeProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signalCode = null;
  exitCode: number | null = null;
  /** A stop asked for before the process started, sent once it has a PID. */
  private pendingKill: NodeJS.Signals | null = null;

  constructor(private readonly child: UtilityProcess) {
    super();
    child.stdout?.pipe(this.stdout, { end: false });
    child.stderr?.pipe(this.stderr, { end: false });
    child.once("spawn", () => {
      if (this.pendingKill) this.kill(this.pendingKill);
      this.emit("spawn");
    });
    child.once("exit", (code) => {
      this.exitCode = code;
      this.emit("exit", code, null);
      void Promise.all([ended(child.stdout), ended(child.stderr)]).then(() => {
        this.stdout.end();
        this.stderr.end();
        this.emit("close", code, null);
      });
    });
  }

  get pid() {
    return this.child.pid;
  }

  kill(signal: NodeJS.Signals = "SIGTERM") {
    const pid = this.child.pid;
    if (pid === undefined) {
      if (this.exitCode !== null) return false;
      this.pendingKill = signal;
      return true;
    }
    if (process.platform === "win32") return this.child.kill();
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  writeInput(input: string) {
    if (this.child.pid !== undefined) this.child.postMessage(input);
    else this.child.once("spawn", () => this.child.postMessage(input));
  }
}

function ended(stream: NodeJS.ReadableStream | null) {
  return new Promise<void>((resolve) => {
    if (!stream) return resolve();
    stream.once("end", resolve);
    setTimeout(resolve, OUTPUT_AFTER_EXIT_MS);
  });
}
