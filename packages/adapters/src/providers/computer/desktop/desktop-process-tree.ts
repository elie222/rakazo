import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import type { NodeProcess } from "@rakazo/core/node/node-process";
import { forkNode } from "@rakazo/core/node/node-process";
import koffi from "koffi";

export interface NativeProcessTree {
  alive(): boolean;
  kill(): void;
  close(): void;
}

let windowsApi: ReturnType<typeof loadWindowsApi> | undefined;
function loadWindowsApi() {
  const library = koffi.load("kernel32.dll");
  const limits = koffi.struct("RakazoJobLimits", {
    PerProcessUserTimeLimit: "int64_t",
    PerJobUserTimeLimit: "int64_t",
    LimitFlags: "uint32_t",
    MinimumWorkingSetSize: "size_t",
    MaximumWorkingSetSize: "size_t",
    ActiveProcessLimit: "uint32_t",
    Affinity: "uintptr_t",
    PriorityClass: "uint32_t",
    SchedulingClass: "uint32_t",
  });
  const io = koffi.struct("RakazoJobIoCounters", {
    ReadOperationCount: "uint64_t",
    WriteOperationCount: "uint64_t",
    OtherOperationCount: "uint64_t",
    ReadTransferCount: "uint64_t",
    WriteTransferCount: "uint64_t",
    OtherTransferCount: "uint64_t",
  });
  const extended = koffi.struct("RakazoJobExtendedLimits", {
    BasicLimitInformation: limits,
    IoInfo: io,
    ProcessMemoryLimit: "size_t",
    JobMemoryLimit: "size_t",
    PeakProcessMemoryUsed: "size_t",
    PeakJobMemoryUsed: "size_t",
  });
  return {
    create: library.func("void * __stdcall CreateJobObjectW(void *, void *)"),
    limits: library.func("int __stdcall SetInformationJobObject(void *, int, void *, uint32_t)"),
    open: library.func("void * __stdcall OpenProcess(uint32_t, int, uint32_t)"),
    assign: library.func("int __stdcall AssignProcessToJobObject(void *, void *)"),
    query: library.func(
      "int __stdcall QueryInformationJobObject(void *, int, void *, uint32_t, void *)",
    ),
    terminate: library.func("int __stdcall TerminateJobObject(void *, uint32_t)"),
    close: library.func("int __stdcall CloseHandle(void *)"),
    size: koffi.sizeof(extended),
    flagsOffset:
      koffi.offsetof(extended, "BasicLimitInformation") + koffi.offsetof(limits, "LimitFlags"),
  };
}

function windowsProcessTree(pid: number): NativeProcessTree {
  windowsApi ??= loadWindowsApi();
  const api = windowsApi;
  const job = api.create(null, null);
  if (!job) throw new Error("Could not own the local command process");
  const limits = Buffer.alloc(api.size);
  limits.writeUInt32LE(0x2000, api.flagsOffset); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  const processHandle = api.open(0x0101, 0, pid); // PROCESS_SET_QUOTA | PROCESS_TERMINATE
  try {
    if (
      !api.limits(job, 9, limits, limits.length) ||
      !processHandle ||
      !api.assign(job, processHandle)
    ) {
      throw new Error("Could not own the local command process");
    }
  } catch (error) {
    api.close(job);
    throw error;
  } finally {
    if (processHandle) api.close(processHandle);
  }
  let closed = false;
  return {
    alive() {
      if (closed) return false;
      const accounting = Buffer.alloc(48); // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
      return (
        !api.query(job, 1, accounting, accounting.length, null) || accounting.readUInt32LE(40) > 0
      );
    },
    kill() {
      if (!closed) api.terminate(job, 130);
    },
    close() {
      if (!closed) {
        closed = true;
        api.close(job);
      }
    },
  };
}

// The wrapper waits for its input until the parent assigns its Windows Job. Commands and
// credentials go through that input, never the command line. Descendants inherit the Job.
// Keep console applications attached; our Job owns descendants across wrapper exit.
// It exits itself: an Electron utility process never does.
const WINDOWS_COMMAND_WRAPPER = `
const { spawn } = require('node:child_process');
const run = (input) => {
  const { argv, env } = JSON.parse(input);
  const child = spawn(argv[0], argv.slice(1), { env, shell: false, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  child.on('error', (error) => { console.error(error.message); process.exit(1); });
  child.on('exit', (code) => process.exit(code ?? 1));
};
if (process.parentPort) process.parentPort.once('message', (event) => run(event.data));
else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => run(input));
}
`;

export function spawnOwnedCommand(
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): {
  child: ChildProcess | NodeProcess;
  tree: NativeProcessTree;
} {
  if (process.platform === "win32") return spawnWindowsOwnedCommand(argv, cwd, env);
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd,
    env,
    detached: true,
    shell: false,
    windowsHide: true,
  });
  const pid = child.pid;
  const tree: NativeProcessTree = {
    alive() {
      if (!pid) return false;
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    kill() {
      if (pid) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    },
    close() {},
  };
  child.stdin.on("error", () => undefined);
  return { child, tree };
}

/** A Node process holds the command until it is in our Job, which needs its PID once it starts. */
function spawnWindowsOwnedCommand(argv: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = forkNode({ code: WINDOWS_COMMAND_WRAPPER, args: [], cwd, env });
  let owned: NativeProcessTree | undefined;
  let killed = false;
  const own = () => {
    try {
      owned = windowsProcessTree(child.pid!);
    } catch (error) {
      child.kill("SIGKILL");
      child.emit("error", error);
      return;
    }
    if (killed) owned.kill();
    else child.writeInput(JSON.stringify({ argv, env }));
  };
  child.once("spawn", own);
  const tree: NativeProcessTree = {
    alive: () => (owned ? owned.alive() : !killed && child.exitCode === null),
    kill() {
      killed = true;
      if (owned) owned.kill();
      else child.kill("SIGKILL");
    },
    close: () => owned?.close(),
  };
  return { child, tree };
}
