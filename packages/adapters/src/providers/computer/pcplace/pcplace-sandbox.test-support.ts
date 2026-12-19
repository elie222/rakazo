import type { UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { parse } from "shell-quote";
import { TarReader } from "../../../computers/sandbox/exec-computer.js";
import { fakeWorkspaceArchive } from "../../../computers/sandbox/remote-desktop-sandbox.test-support.js";
import { findEntryRecord } from "../../../computers/sandbox/workspace-shell.test-support.js";
import {
  desktopCommandResponder,
  simpleCommand,
} from "../../../computers/screens/linux-desktop.test-support.js";
import type { PcplaceFetch } from "./pcplace-api.js";
import { PCPLACE_COMMAND_MARK } from "./pcplace-commands.js";
import { PcplaceSandboxProvider } from "./pcplace-sandbox.js";

interface EmulatedPc {
  state: "creating" | "running" | "paused" | "failed";
  size: string;
  files: Map<string, { content: Uint8Array; mode: number }>;
  respond: ReturnType<typeof desktopCommandResponder>;
  /** Jobs started and not yet removed: their result, or undefined while they run. */
  jobs: Map<string, Output | undefined>;
}

type Output = { exitCode: number; stdout: string; stderr: string };

/**
 * The PC Place REST API in memory: PCs and their lifecycle, exec, and tar uploads. Its shell
 * understands only what the adapter sends: the job wrapper, base64 file reads, desktop runtime
 * scripts, mkdir, find, stat, chmod, rm, `env`, `echo` and `printenv`.
 */
export class PcplaceEmulator {
  readonly pcs = new Map<string, EmulatedPc>();
  /** Every request, as `METHOD /path`, in order. */
  readonly requests: string[] = [];
  /** Every job's script, as read on stdin, in order. */
  readonly scripts: string[] = [];
  /** Every exec's command line, in order. */
  readonly commands: string[] = [];
  /** Jobs whose processes were killed. */
  readonly killed: string[] = [];
  /** How many reads of a new PC report it still being made. */
  creatingReads = 0;
  /** A new PC ends up `failed` instead of running. */
  failsToStart = false;
  /** How many execs after a start answer as a VM agent that is not up yet. */
  agentStartingExecs = 0;
  /** Commands matching this run until killed, or until `finish` gives their result. */
  hangs: (command: string) => boolean = () => false;
  /** Whether a kill ends a job's processes. */
  killWorks = true;
  /**
   * A network fault for a request, as `METHOD /path` and its exec command if any: "lost" carries
   * the request out and then loses its reply, "unreachable" never reaches the API.
   */
  fault: (request: string, command?: string) => "lost" | "unreachable" | undefined = () =>
    undefined;

  readonly fetch: PcplaceFetch = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    this.requests.push(`${method} ${url.pathname}`);
    const command =
      typeof init.body === "string" ? (JSON.parse(init.body).command as string) : undefined;
    const fault = this.fault(`${method} ${url.pathname}`, command);
    if (fault === "unreachable") throw new TypeError("fetch failed");
    const response = await this.answer(url, method, init);
    if (fault === "lost") throw new TypeError("fetch failed");
    return response;
  };

  private async answer(url: URL, method: string, init: RequestInit): Promise<Response> {
    if ((init.headers as Record<string, string>).authorization !== "Bearer test-pcplace")
      return json(401, { error: "unknown token" });
    if (url.pathname === "/v1/pcs" && method === "POST") {
      const body = JSON.parse(String(init.body));
      this.pcs.set(body.name, {
        state: "creating",
        size: body.size,
        files: new Map(),
        respond: desktopCommandResponder(),
        jobs: new Map(),
      });
      return json(202, { name: body.name, state: "creating", size: body.size });
    }
    const match = url.pathname.match(/^\/v1\/pcs\/([^/]+)(\/.*)?$/);
    const name = match && decodeURIComponent(match[1]!);
    const pc = name && this.pcs.get(name);
    if (!name || !pc) return json(404, { error: `no PC named ${name} on your account` });
    const action = match[2] ?? "";
    const view = () =>
      json(200, { name, state: pc.state, size: pc.size, desktop: `https://${name}.on.pc.place` });
    if (action === "" && method === "GET") {
      if (pc.state === "creating" && this.creatingReads-- <= 0)
        pc.state = this.failsToStart ? "failed" : "running";
      return view();
    }
    if (pc.state === "creating") return json(409, { error: `${name} is still being made` });
    if (action === "" && method === "DELETE") {
      this.pcs.delete(name);
      return json(200, { name, deleted: true });
    }
    if (action === "/pause") {
      pc.state = "paused";
      return view();
    }
    if (action === "/start") {
      pc.state = "running";
      return view();
    }
    if (pc.state === "paused") return json(409, { error: `${name} is paused: start it first` });
    if (action === "/files") {
      const directory = url.searchParams.get("path") ?? "/home/pc";
      const reader = new TarReader(64 * 1024 * 1024);
      const files = reader
        .push(Buffer.from(init.body as Uint8Array))
        .map((file) => ({ ...file, path: `${directory.replace(/\/$/, "")}/${file.path}` }));
      // /home/user links to the PC's home, and tar will not write through a link it meets.
      if (
        !`${directory}/`.startsWith("/home/user/") &&
        files.some((file) => file.path.startsWith("/home/user/"))
      )
        return json(400, { error: `couldn't unpack it into ${directory}` });
      for (const file of files)
        pc.files.set(file.path, { content: file.content, mode: file.executable ? 0o700 : 0o600 });
      return json(200, { path: directory });
    }
    if (action === "/exec") {
      const body = JSON.parse(String(init.body));
      this.commands.push(body.command);
      if (this.agentStartingExecs > 0) {
        this.agentStartingExecs--;
        return json(200, exec(1, "", "Error: VM agent isn't currently running\n"));
      }
      const { exitCode, stdout, stderr } = this.exec(pc, body.command, body.stdin ?? "");
      return json(200, exec(exitCode, stdout, stderr));
    }
    return json(404, { error: "no such call" });
  }

  /** Ends a hanging job with this result, as if its command had exited. */
  finish(job: string, result: Output) {
    for (const pc of this.pcs.values()) if (pc.jobs.has(job)) pc.jobs.set(job, result);
  }

  /** The id of every job still running. */
  running(): string[] {
    return [...this.pcs.values()].flatMap((pc) =>
      [...pc.jobs].filter(([, result]) => !result).map(([job]) => job),
    );
  }

  private exec(pc: EmulatedPc, command: string, stdin: string): Output {
    const job = command.match(/^d='\/tmp\/rakazo-job-([\w-]+)'/)?.[1];
    if (job && command.includes("setsid bash")) {
      this.scripts.push(stdin);
      const mark = stdin.indexOf(`${PCPLACE_COMMAND_MARK}\n`);
      const prelude = stdin.slice(0, mark);
      const script = stdin.slice(mark + PCPLACE_COMMAND_MARK.length + 1);
      if (this.hangs(script)) {
        pc.jobs.set(job, undefined);
        return collect(pc, job);
      }
      pc.jobs.set(job, this.shell(pc, script, environment(prelude)));
      return collect(pc, job);
    }
    if (job && command.includes("pkill")) {
      if (!this.killWorks) return { exitCode: 1, stdout: "", stderr: "" };
      this.killed.push(job);
      pc.jobs.delete(job);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (job) return collect(pc, job);
    const read = command.match(/^\[ -f '([^']+)' \]/);
    if (read) return readPart(pc, read[1]!, command);
    const offset = command.match(/^tail -c \+(\d+) -- '([^']+)'/);
    if (offset) {
      const content = pc.files.get(offset[2]!)!.content;
      const part = content.subarray(Number(offset[1]) - 1, Number(offset[1]) - 1 + chunk(command));
      return { exitCode: 0, stdout: Buffer.from(part).toString("base64"), stderr: "" };
    }
    return this.shell(pc, command, {});
  }

  private shell(pc: EmulatedPc, command: string, env: Record<string, string>): Output {
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    const desktop = pc.respond(command) ?? fakeWorkspaceArchive(command, pc.files);
    if (desktop) return { ...desktop, stderr: desktop.stderr ?? "" };
    const parsed = parse(command, (key) => env[key] ?? "");
    const argv = parsed.filter((token): token is string => typeof token === "string");
    if (argv[0] === "rm") {
      for (const path of argv.slice(2)) pc.files.delete(path);
      return ok();
    }
    if (argv[0] === "mkdir") return ok();
    if (argv[0] === "chmod") {
      for (const path of argv.slice(3)) {
        const file = pc.files.get(path);
        if (file) file.mode = argv[1] === "700" ? 0o700 : 0o600;
      }
      return ok();
    }
    if (argv[0] === "stat") {
      const file = pc.files.get(argv.at(-1)!);
      if (!file) return { exitCode: 1, stdout: "", stderr: "stat: No such file or directory\n" };
      return ok(`${file.content.byteLength} ${file.mode.toString(8)}\n`);
    }
    if (argv[0] === "find") return ok(listing(pc, argv[1]!));
    // Scripts with shell operators are setup the emulator has no state for.
    if (argv.length !== parsed.length || argv[0] === "bash") return ok();
    const { exitCode = 0, stdout = "" } = simpleCommand(argv, env);
    return { exitCode, stdout, stderr: "" };
  }
}

/** What the wait script answers: the job's output once it has ended, else that it still runs. */
function collect(pc: EmulatedPc, job: string): Output {
  if (!pc.jobs.has(job)) return { exitCode: 76, stdout: "", stderr: `rakazo job missing ${job}\n` };
  const result = pc.jobs.get(job);
  if (!result) return { exitCode: 75, stdout: "", stderr: `rakazo job running ${job}\n` };
  return result;
}

/** The variables a job script exports before its command. */
function environment(prelude: string): Record<string, string> {
  const env: Record<string, string> = {};
  const tokens = parse(prelude);
  tokens.forEach((token, index) => {
    if (tokens[index - 1] !== "export" || typeof token !== "string") return;
    const at = token.indexOf("=");
    env[token.slice(0, at)] = token.slice(at + 1);
  });
  return env;
}

function chunk(command: string): number {
  return Number(command.match(/head -c (\d+)/)![1]);
}

/** The first read of a file: its size, then its first part in base64. */
function readPart(pc: EmulatedPc, path: string, command: string): Output {
  const file = pc.files.get(path);
  if (!file) return { exitCode: 1, stdout: "", stderr: `no such file: ${path}\n` };
  const first = Buffer.from(file.content.subarray(0, chunk(command))).toString("base64");
  return { exitCode: 0, stdout: `${file.content.byteLength}\n${first}`, stderr: "" };
}

/** `find -printf FIND_ENTRY_FORMAT` over the emulated files, directories implied by their paths. */
function listing(pc: EmulatedPc, directory: string): string {
  const entries = new Map<string, string>();
  for (const [path, file] of pc.files) {
    if (!path.startsWith(`${directory}/`)) continue;
    const [name, ...rest] = path.slice(directory.length + 1).split("/");
    entries.set(
      name!,
      rest.length
        ? findEntryRecord("d", 4096, "755", name!)
        : findEntryRecord("f", file.content.byteLength, file.mode, name!),
    );
  }
  return [...entries.values()].join("");
}

/** Like PC Place, an exec reply keeps 1 MiB of each stream. */
function exec(exitCode: number, stdout: string, stderr: string) {
  const cap = (text: string) =>
    Buffer.from(text)
      .subarray(0, 1024 * 1024)
      .toString();
  return { exit_code: exitCode, timed_out: false, stdout: cap(stdout), stderr: cap(stderr) };
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The real PC Place adapter over the in-memory API. */
export function emulatedPcplace(
  emulator = new PcplaceEmulator(),
  machines?: UnreferencedMachineRecords,
  onUnsafeStop?: (providerRef: string) => Promise<void>,
) {
  return {
    emulator,
    provider: new PcplaceSandboxProvider(
      { apiKey: "test-pcplace", unreferencedMachines: machines, onUnsafeStop },
      emulator.fetch,
    ),
  };
}
