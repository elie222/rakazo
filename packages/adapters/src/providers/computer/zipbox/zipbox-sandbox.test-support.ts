import type { UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import type { ExecEvent, ZipboxErrorCode } from "@zipbox/sdk";
import { ZipboxError } from "@zipbox/sdk";
import { parse } from "shell-quote";
import { fakeWorkspaceArchive } from "../../../computers/sandbox/remote-desktop-sandbox.test-support.js";
import { findEntryRecord } from "../../../computers/sandbox/workspace-shell.test-support.js";
import {
  desktopCommandResponder,
  simpleCommand,
} from "../../../computers/screens/linux-desktop.test-support.js";
import { ZIPBOX_MAX_TRANSFER_BYTES } from "./zipbox-computer.js";
import type { ZipboxApi, ZipboxBox, ZipboxExecOptions, ZipboxTier } from "./zipbox-sandbox.js";
import { ZipboxSandboxProvider } from "./zipbox-sandbox.js";

interface EmulatedBox {
  name: string;
  status: "running" | "stopping" | "paused";
  tier: ZipboxTier;
  files: Map<string, { content: Uint8Array; mode: number }>;
  dirs: Set<string>;
  published: Set<number>;
  respond: ReturnType<typeof desktopCommandResponder>;
}

function zipboxError(code: ZipboxErrorCode, message: string, status: number) {
  return new ZipboxError({ code, message, status });
}

/**
 * In-memory Zipbox SDK: box lifecycle by name, foreground commands, files, published ports, and
 * the SDK's own error, so the real adapter's translation runs offline. Like Zipbox, a create
 * under a name the account already uses returns that box, a write needs its directory to exist,
 * a paused box refuses box calls, and one write carries at most `maxWriteBytes`. Its shell
 * understands only what the adapter sends: desktop runtime scripts, mkdir, find, stat, chmod,
 * joining file parts, `env`, `echo`, and `printenv`.
 */
export class ZipboxEmulator implements ZipboxApi {
  readonly boxes = new Map<string, EmulatedBox>();
  /** Every request the adapter made, in order. */
  readonly requests: string[] = [];
  /** Every command the adapter ran, in order. */
  readonly commands: string[] = [];
  /** Commands matching this never exit on their own; they end on kill, abort, or their deadline. */
  hangs: (command: string) => boolean = () => false;
  /** Commands matching this exit 1. */
  fails: (command: string) => boolean = () => false;
  /** Extra stdout a command prints before its own, as chunks. */
  prints: (command: string) => string[] = () => [];
  /** Writes to paths matching this fail, as a dropped transfer does. */
  writeFails: (path: string) => boolean = () => false;
  /** Largest file one write carries. */
  maxWriteBytes = ZIPBOX_MAX_TRANSFER_BYTES;
  /** Upcoming calls that the API refuses with 429. */
  rateLimited = 0;
  /** Commands killed by id. */
  readonly killed: string[] = [];
  /** Thrown by the next command kill, as a transport failure is. */
  killError: Error | undefined;
  private readonly running = new Map<string, () => void>();
  private sequence = 0;

  async create(name: string, tier: ZipboxTier): Promise<ZipboxBox> {
    this.request(`create ${name} ${tier}`);
    // Like Zipbox, a create under a name the account holds returns that box, resumed.
    for (const [id, box] of this.boxes) {
      if (box.name !== name) continue;
      box.status = "running";
      return this.box(id);
    }
    const id = `sbx_${++this.sequence}`;
    this.boxes.set(id, {
      name,
      status: "running",
      tier,
      files: new Map(),
      dirs: new Set(["/", "/tmp"]),
      published: new Set(),
      respond: desktopCommandResponder(),
    });
    return this.box(id);
  }

  async get(id: string) {
    this.request(`get ${id}`);
    const { status, tier } = this.require(id);
    return { status, tier };
  }

  async resume(id: string) {
    this.request(`resume ${id}`);
    const box = this.require(id);
    if (box.status === "running") throw zipboxError("conflict", "box is running", 409);
    box.status = "running";
  }

  async pause(id: string) {
    this.request(`pause ${id}`);
    const box = this.require(id);
    box.status = "paused";
    for (const stop of this.running.values()) stop();
  }

  async delete(id: string, signal?: AbortSignal) {
    this.request(`delete ${id}`);
    signal?.throwIfAborted();
    this.require(id);
    this.boxes.delete(id);
  }

  box(id: string): ZipboxBox {
    return {
      id,
      maxWriteBytes: this.maxWriteBytes,
      exec: (command, options) => this.exec(id, command, options),
      kill: async (commandId) => {
        this.request(`kill ${commandId}`);
        const failure = this.killError;
        this.killError = undefined;
        if (failure) throw failure;
        const stop = this.running.get(commandId);
        if (!stop) throw zipboxError("not_found", `no command ${commandId}`, 404);
        this.killed.push(commandId);
        this.running.delete(commandId);
        stop();
      },
      read: async (path) => {
        this.request(`read ${path}`);
        const file = this.awake(id).files.get(path);
        if (!file) throw zipboxError("not_found", `${path} not found`, 404);
        return new Uint8Array(file.content);
      },
      write: async (path, data) => {
        this.request(`write ${path}`);
        const box = this.awake(id);
        const parent = path.slice(0, path.lastIndexOf("/")) || "/";
        if (!box.dirs.has(parent)) throw zipboxError("not_found", `${parent} not found`, 404);
        if (this.writeFails(path)) throw zipboxError("unavailable", "connection reset", 503);
        if (data.byteLength > this.maxWriteBytes)
          throw zipboxError("invalid_request", "body is too large", 413);
        box.files.set(path, { content: new Uint8Array(data), mode: 0o644 });
      },
      publish: async (port) => {
        this.request(`publish ${id} ${port}`);
        const box = this.awake(id);
        box.published.add(port);
        return `https://p${port}--${box.name}.zbox.test`;
      },
    };
  }

  private request(name: string) {
    this.requests.push(name);
    if (this.rateLimited > 0) {
      this.rateLimited--;
      throw zipboxError("rate_limited", "Too many requests", 429);
    }
  }

  private require(id: string): EmulatedBox {
    const box = this.boxes.get(id);
    if (!box) throw zipboxError("not_found", "box not found", 404);
    return box;
  }

  /** A box call on a deleted or paused box, as the SDK's wait ends it. */
  private awake(id: string): EmulatedBox {
    const box = this.boxes.get(id);
    if (!box) throw zipboxError("conflict", "box is gone", 409);
    if (box.status !== "running") throw zipboxError("box_not_running", "box is paused", 409);
    return box;
  }

  private async *exec(
    id: string,
    command: string,
    options: ZipboxExecOptions,
  ): AsyncGenerator<ExecEvent> {
    this.request(`run ${id}`);
    const box = this.awake(id);
    this.commands.push(command);
    const commandId = `cmd_${++this.sequence}`;
    yield { type: "start", cursor: "0", id: commandId };
    for (const data of this.prints(command)) yield { type: "stdout", cursor: "0", data };
    if (!this.hangs(command)) {
      const { exitCode, stdout, stderr } = this.shell(box, command, options.env ?? {});
      if (stdout) yield { type: "stdout", cursor: "0", data: stdout };
      if (stderr) yield { type: "stderr", cursor: "0", data: stderr };
      yield { type: "exit", cursor: "0", state: "exited", exitCode, signal: null, timedOut: false };
      return;
    }
    const ended = await new Promise<"deadline" | "abort" | "killed">((resolve) => {
      const timer = setTimeout(() => resolve("deadline"), options.timeoutMs ?? 60_000);
      const end = (reason: "abort" | "killed") => () => {
        clearTimeout(timer);
        resolve(reason);
      };
      this.running.set(commandId, end("killed"));
      options.signal?.addEventListener("abort", end("abort"), { once: true });
    });
    // The box ends a foreground command whose stream disconnected, a moment later.
    if (ended === "abort") throw options.signal?.reason;
    this.running.delete(commandId);
    yield {
      type: "exit",
      cursor: "0",
      state: "exited",
      exitCode: 137,
      signal: "KILL",
      timedOut: ended === "deadline",
    };
  }

  private shell(
    box: EmulatedBox,
    command: string,
    env: Record<string, string>,
  ): { exitCode: number; stdout: string; stderr: string } {
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    if (this.fails(command)) return { exitCode: 1, stdout: "", stderr: "permission denied\n" };
    const removed = command.startsWith("rm -f -- ") ? parse(command.slice("rm -f -- ".length)) : [];
    if (removed.length && removed.every((path) => typeof path === "string")) {
      for (const path of removed) box.files.delete(path as string);
      return ok();
    }
    const desktop = box.respond(command) ?? fakeWorkspaceArchive(command, box.files);
    if (desktop) return desktop;
    const join = command.match(/^cat -- (.+) > '[^']+' && mv -fT -- '[^']+' ('[^']+')$/);
    if (join) {
      const parts = parse(join[1]!).filter((token): token is string => typeof token === "string");
      const content = Buffer.concat(parts.map((part) => box.files.get(part)!.content));
      box.files.set(String(parse(join[2]!)[0]), { content: new Uint8Array(content), mode: 0o644 });
      return ok();
    }
    const parsed = parse(command, (name) => env[name] ?? "");
    const argv = parsed.filter((token): token is string => typeof token === "string");
    if (argv[0] === "bash" && argv[1] === "-c" && argv[2]?.startsWith("rm -f -- "))
      return this.shell(box, argv[2], env);
    if (argv[0] === "mkdir") {
      for (const path of argv.slice(1).filter((arg) => arg.startsWith("/")))
        for (let dir = path; dir && !box.dirs.has(dir); dir = dir.slice(0, dir.lastIndexOf("/")))
          box.dirs.add(dir);
      return ok();
    }
    if (argv[0] === "chmod") {
      for (const path of argv.slice(3)) {
        const file = box.files.get(path);
        if (file) file.mode = argv[1] === "700" ? 0o700 : 0o644;
      }
      return ok();
    }
    if (argv[0] === "stat") {
      const file = box.files.get(argv.at(-1)!);
      if (!file) return { exitCode: 1, stdout: "", stderr: "stat: No such file\n" };
      return ok(`${file.content.byteLength} ${file.mode.toString(8)}\n`);
    }
    if (argv[0] === "find") return ok(listing(box, argv[1]!));
    // Scripts with shell operators are setup the emulator has no state for.
    if (argv.length !== parsed.length || argv[0] === "bash") return ok();
    const { exitCode = 0, stdout = "" } = simpleCommand(argv, env);
    return { exitCode, stdout, stderr: "" };
  }
}

/** `find -printf FIND_ENTRY_FORMAT` over the emulated files, directories implied by their paths. */
function listing(box: EmulatedBox, directory: string): string {
  const entries = new Map<string, string>();
  for (const [path, file] of box.files) {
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

/** The real Zipbox adapter, SDK translation included, over the in-memory emulator. */
export function emulatedZipbox(
  emulator = new ZipboxEmulator(),
  machines?: UnreferencedMachineRecords,
) {
  const provider = () =>
    new ZipboxSandboxProvider(
      {
        apiKey: "test-zipbox-key",
        onUnsafeStop: async (id) => {
          emulator.requests.push(`fence ${id}`);
        },
        ...(machines && { unreferencedMachines: machines }),
      },
      async () => emulator,
    );
  return { emulator, provider };
}
