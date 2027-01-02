import { randomUUID } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import type {
  AdapterContext,
  CommandRequest,
  ComputerFileEntry,
  ComputerRef,
  PortableFile,
  ProcessEvent,
} from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { COMPUTER_CACHE_ENV } from "@rakazo/core/node/desktop-runtime";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import {
  shouldSkipPortableWorkspaceFile,
  workspaceSaveFindCommand,
  workspaceTarOptions,
} from "../../storage/workspace-save-policy.js";
import {
  normalizeWorkspacePath,
  shellQuote,
  workspaceCwd,
  workspacePath,
  workspaceRelativePath,
} from "../screens/computer-support.js";
import { sandboxCommandArgv } from "./sandbox-command-environment.js";
import { abortedCommandEvents } from "./sandbox-command-events.js";
import { FIND_ENTRY_FORMAT, parseFindEntries } from "./workspace-shell.js";

/** The published computer image's user home, which is also the portable workspace. */
export const COMPUTER_IMAGE_WORKSPACE = "/home/rakazo";
const WORKSPACE = COMPUTER_IMAGE_WORKSPACE;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** How long the `timeout` wrapper waits after SIGTERM before it kills the command's process group. */
export const COMMAND_KILL_AFTER_MS = 5_000;
const BULK_TRANSFER_TIMEOUT_MS = 30 * 60_000;

// The pinned Computer image is deliberately immutable at runtime and runs as
// uid 1000 with no privilege escalation. Validate its baked desktop tools
// instead of using the generic sandbox bootstrap, which tries apt via sudo
// when optional scrot is absent. ImageMagick's import is the supported capture
// fallback in this image.
const PREPARE_COMPUTER_IMAGE_DESKTOP = [
  'missing=""',
  'for command in python3 flock Xvfb xdpyinfo x11vnc fluxbox xdotool wmctrl xterm websockify; do command -v "$command" >/dev/null 2>&1 || missing="$missing $command"; done',
  'if ! command -v scrot >/dev/null 2>&1 && ! command -v import >/dev/null 2>&1; then missing="$missing scrot-or-import"; fi',
  'if [ ! -d /usr/share/novnc ] && [ ! -d /opt/noVNC ]; then missing="$missing novnc"; fi',
  'if [ -n "$missing" ]; then echo "computer image is missing required desktop tools:$missing" >&2; exit 1; fi',
].join("\n");

export type RawExecEvent =
  | { type: "stdout" | "stderr"; data: Buffer }
  | { type: "exit"; code: number };

/**
 * Runs an argv in the computer as its image user and streams raw output. A provider's transport
 * finishes with exit 130 after cancellation and 124 when `timeoutMs` (plus a grace) passes.
 *
 * `holdStdinOpen`, when true, asks the transport to keep the stdin stream open after `stdin`
 * ends instead of signalling end-of-stream. Every caller pairs this with a command that
 * terminates on its own (an exact-length read or a tar archive's end-of-archive marker), so
 * the command's exit status arrives on the normal channel. Transports that can carry an EOF
 * may ignore this flag; transports whose exec proxy has no stdin close-frame (v4-only
 * WebSocket servers) must honour it, because there an end-of-stream closes the whole
 * connection and the exit status is lost.
 */
export type RawExec = (
  computer: ComputerRef,
  command: string[],
  signal: AbortSignal,
  timeoutMs: number,
  stdin?: Readable,
  tty?: boolean,
  holdStdinOpen?: boolean,
) => AsyncIterable<RawExecEvent>;

/** How long past its own timeout a command's transport waits before giving up on it. */
const RAW_EXEC_TIMEOUT_GRACE_MS = 10_000;
// A workspace tar can run far ahead of the reader. 8 MiB absorbs a burst and, per exec,
// stays far under a 1536 MiB process limit when several execs are in flight. Resume at
// half of that so the transport is not paused and resumed on every chunk.
const STDOUT_HIGH_WATER_BYTES = 8 * 1024 * 1024;
const STDOUT_LOW_WATER_BYTES = STDOUT_HIGH_WATER_BYTES / 2;

/**
 * The events of one raw exec, in the order its transport produced them. Cancellation ends it
 * with exit 130 and the timeout with 124, each after a line on stderr; `onStop` tears the
 * transport down first. Queued stdout pauses the transport at 8 MiB (`onPressure(true)`) and
 * resumes it once the reader has taken the queue down to 4 MiB. Stderr, exit and the stop
 * messages are never refused. `stop` and `close` drop whatever stdout is still queued and
 * resume a paused transport. The transport calls `close` when the exec is done with.
 */
export class RawExecChannel {
  private readonly queue: RawExecEvent[] = [];
  private stdoutBytes = 0;
  private pressurePaused = false;
  /** Set once the exec is stopping, so a resumed source cannot refill the queue. */
  private suppressStdout = false;
  private wake: (() => void) | undefined;
  private state: "open" | "ended" | "closed" = "open";
  private settle!: () => void;
  /** Settles once the exec exits, fails or is stopped. */
  readonly settled = new Promise<void>((resolve) => {
    this.settle = resolve;
  });
  /** Why the transport failed, once it has. */
  failure: unknown;
  private readonly timer: NodeJS.Timeout;
  private readonly abort = () => this.stop(130, "command aborted\n");

  constructor(
    private readonly signal: AbortSignal,
    timeoutMs: number,
    private readonly onStop: () => void = () => {},
    private readonly onPressure: (paused: boolean) => void = () => {},
  ) {
    this.timer = setTimeout(
      () => this.stop(124, `command timed out after ${timeoutMs} ms\n`),
      timeoutMs + RAW_EXEC_TIMEOUT_GRACE_MS,
    );
    signal.addEventListener("abort", this.abort, { once: true });
    if (signal.aborted) this.abort();
  }

  get done(): boolean {
    return this.state !== "open";
  }

  /** Stdout bytes sitting in this exec's queue. Zero after `stop` or `close`. */
  get queuedStdoutBytes(): number {
    return this.stdoutBytes;
  }

  /** True while queued stdout is at or over 8 MiB and the transport has been asked to wait. */
  get stdoutPaused(): boolean {
    return this.pressurePaused;
  }

  push(event: RawExecEvent): void {
    if (this.state !== "open" || (event.type === "stdout" && this.suppressStdout)) return;
    this.queue.push(event);
    if (event.type === "stdout") this.noteStdout(event.data.byteLength);
    this.notify();
  }

  finish(code: number): void {
    if (this.state !== "open") return;
    this.queue.push({ type: "exit", code });
    this.end();
  }

  fail(error: unknown): void {
    if (this.state !== "open") return;
    this.failure = error;
    this.end();
  }

  /** Ends the exec with `code` after writing `message` to stderr. */
  stop(code: number, message: string): void {
    if (this.state !== "open") return;
    // Transition before dropQueue() so a synchronous onPressure(false) callback cannot
    // re-enter finish()/fail() and emit a duplicate exit event.
    this.state = "ended";
    this.disarm();
    this.suppressStdout = true;
    this.dropQueue();
    this.queue.push({ type: "stderr", data: Buffer.from(message) });
    this.queue.push({ type: "exit", code });
    this.settle();
    this.notify();
    this.onStop();
  }

  /** Yields every event until the exec ends; check `failure` afterwards. */
  async *drain(): AsyncIterable<RawExecEvent> {
    while (this.state === "open" || this.queue.length > 0) {
      const event = this.queue.shift();
      if (!event) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        continue;
      }
      if (event.type === "stdout") {
        this.stdoutBytes -= event.data.byteLength;
        this.releaseIfDrained();
      }
      yield event;
    }
  }

  close(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.suppressStdout = true;
    this.dropQueue();
    this.disarm();
    this.settle();
    this.notify();
  }

  private noteStdout(bytes: number): void {
    this.stdoutBytes += bytes;
    if (this.pressurePaused || this.stdoutBytes < STDOUT_HIGH_WATER_BYTES) return;
    this.pressurePaused = true;
    this.onPressure(true);
  }

  private releaseIfDrained(): void {
    if (!this.pressurePaused || this.stdoutBytes > STDOUT_LOW_WATER_BYTES) return;
    this.pressurePaused = false;
    this.onPressure(false);
  }

  /** Forgets queued events and lets a paused transport proceed or unwind. */
  private dropQueue(): void {
    this.queue.length = 0;
    this.stdoutBytes = 0;
    this.releaseIfDrained();
  }

  private disarm() {
    clearTimeout(this.timer);
    this.signal.removeEventListener("abort", this.abort);
  }

  private end() {
    this.state = "ended";
    this.disarm();
    this.settle();
    this.notify();
  }

  private notify() {
    this.wake?.();
    this.wake = undefined;
  }
}

class CommandOutputTooLargeError extends Error {
  constructor(
    message: string,
    /** How much of the output was the command's own, not its diagnostics. */
    readonly stdoutBytes: number,
  ) {
    super(message);
  }
}

/**
 * Commands, files and workspace transfer for a computer started from the published computer
 * image, over any exec transport. Providers supply the transport and the machine lifecycle.
 */
export class ExecComputer {
  constructor(
    private readonly exec: RawExec,
    /** Names the provider in error messages. */
    private readonly label: string,
  ) {}

  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const command = [
      "set -eu",
      `mkdir -p -- ${shellQuote(WORKSPACE)} ${shellQuote(`${WORKSPACE}/.browser-profiles`)}`,
      PREPARE_COMPUTER_IMAGE_DESKTOP,
    ].join("\n");
    const result = await this.run(computer, ["bash", "-c", command], context, 300_000);
    if (result.code !== 0) {
      throw new Error(result.stderr || `could not prepare ${this.label} computer`);
    }
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    if (context.signal.aborted) {
      yield* abortedCommandEvents();
      return;
    }
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    const command = commandRequestArgv(request, timeoutMs);
    const decoders = {
      stdout: new TextDecoder(),
      stderr: new TextDecoder(),
    };
    for await (const event of this.exec(
      computer,
      command,
      context.signal,
      timeoutMs,
      undefined,
      request.pty === true,
    )) {
      if (event.type === "exit") {
        const stdoutTail = decoders.stdout.decode();
        const stderrTail = decoders.stderr.decode();
        if (stdoutTail) yield { type: "stdout", data: stdoutTail };
        if (stderrTail) yield { type: "stderr", data: stderrTail };
        yield event;
        continue;
      }
      const data = decoders[event.type].decode(event.data, { stream: true });
      if (data) yield { type: event.type, data };
    }
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const relative = workspaceRelativePath(WORKSPACE, directory);
    const target = workspacePath(WORKSPACE, relative);
    const result = await this.run(
      computer,
      ["find", target, "-mindepth", "1", "-maxdepth", "1", "-printf", FIND_ENTRY_FORMAT],
      context,
    );
    if (result.code !== 0) throw new Error(result.stderr || "could not list computer files");
    const entries: ComputerFileEntry[] = [];
    for (const entry of parseFindEntries(result.stdout)) {
      if (entry.type !== "d" && entry.type !== "f") continue;
      entries.push({
        path: normalizeWorkspacePath(path.posix.join(relative, entry.path)),
        kind: entry.type === "d" ? "dir" : "file",
        size: entry.size,
        ...(entry.type === "f" && (entry.mode & 0o111) !== 0 ? { executable: true } : {}),
      });
    }
    return entries.sort((left, right) => left.path.localeCompare(right.path));
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array> {
    const target = workspacePath(WORKSPACE, filePath);
    const maxBytes = options?.maxBytes ?? MAX_FILE_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("invalid file size limit");
    const size = await this.run(computer, ["stat", "-c", "%s", "--", target], context);
    if (size.code !== 0) throw new Error(size.stderr || "could not inspect computer file");
    if (Number(size.stdout.trim()) > maxBytes) {
      throw new SandboxFileTooLargeError(maxBytes);
    }
    const result = await this.collect(computer, ["cat", "--", target], context, maxBytes + 1).catch(
      (error: unknown) => {
        // The file grew after its size was checked. Diagnostics alone are a failed read.
        if (error instanceof CommandOutputTooLargeError && error.stdoutBytes > maxBytes)
          throw new SandboxFileTooLargeError(maxBytes);
        throw error;
      },
    );
    if (result.code !== 0) {
      throw new Error(result.stderr.toString("utf8") || "could not read computer file");
    }
    if (result.stdout.byteLength > maxBytes) {
      throw new SandboxFileTooLargeError(maxBytes);
    }
    return new Uint8Array(result.stdout.buffer, result.stdout.byteOffset, result.stdout.byteLength);
  }

  async writeFile(
    computer: ComputerRef,
    file: PortableFile,
    context: AdapterContext,
  ): Promise<void> {
    const target = workspacePath(WORKSPACE, file.path);
    const content = Buffer.from(file.content);
    const command = [
      "bash",
      "-c",
      [
        "set -eu",
        'target="$1"',
        'mode="$2"',
        'bytes="$3"',
        'directory=$(dirname -- "$target")',
        'mkdir -p -- "$directory"',
        'temporary=$(mktemp "$directory/.rakazo-write.XXXXXX")',
        "trap 'rm -f -- \"$temporary\"' EXIT",
        // Exact-length read: the stdin stream is held open (see RawExec).
        'head -c "$bytes" >"$temporary"',
        'chmod "$mode" -- "$temporary"',
        'mv -f -- "$temporary" "$target"',
        "trap - EXIT",
      ].join("\n"),
      "rakazo-write",
      target,
      file.executable ? "700" : "600",
      String(content.byteLength),
    ];
    const result = await this.collect(
      computer,
      command,
      context,
      1024 * 1024,
      Readable.from(content),
      undefined,
      true,
    );
    if (result.code !== 0) {
      throw new Error(result.stderr.toString("utf8") || "could not write computer file");
    }
  }

  /** The caller quiesces the desktop browsers first so profile databases are consistent. */
  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
  ): AsyncIterable<PortableFile> {
    // One exec streams the whole home as a tar archive. Per-file execs cost a
    // round trip each, which took minutes for a restored home.
    const listing = await this.run(
      computer,
      [
        "bash",
        "-c",
        `cd ${shellQuote(WORKSPACE)} && ${workspaceSaveFindCommand()} -printf '%P\\0'`,
      ],
      context,
    );
    if (listing.code !== 0) {
      throw new Error(listing.stderr || "could not list computer workspace");
    }
    const names = listing.stdout
      .split("\0")
      .filter((name) => name && !shouldSkipPortableWorkspaceFile(name));
    if (names.length === 0) return;
    const reader = new TarReader(MAX_FILE_BYTES);
    const list = Buffer.from(names.map((name) => `${name}\0`).join(""));
    let code = 1;
    let stderr = "";
    // Kata can stall large stdout while exec also has stdin attached. Stage the
    // NUL-delimited file list separately so the archive exec only reads stdout.
    const listPath = `/tmp/rakazo-workspace-${randomUUID()}`;
    try {
      const staged = await this.collect(
        computer,
        [
          "bash",
          "-c",
          // Exact-length read: the stdin stream is held open (see RawExec).
          'umask 077; head -c "$2" > "$1"',
          "rakazo-export-list",
          listPath,
          String(list.byteLength),
        ],
        context,
        1024 * 1024,
        Readable.from([list]),
        BULK_TRANSFER_TIMEOUT_MS,
        true,
      );
      if (staged.code !== 0)
        throw new Error(staged.stderr.toString("utf8") || "could not stage workspace file list");
      for await (const event of this.exec(
        computer,
        withTimeout(
          [
            "tar",
            ...workspaceTarOptions,
            "-c",
            "-C",
            WORKSPACE,
            "--null",
            "--no-recursion",
            "-T",
            listPath,
            "-f",
            "-",
          ],
          BULK_TRANSFER_TIMEOUT_MS,
        ),
        context.signal,
        BULK_TRANSFER_TIMEOUT_MS,
      )) {
        if (event.type === "exit") code = event.code;
        else if (event.type === "stderr") stderr += event.data.toString("utf8");
        else {
          for (const file of reader.push(event.data)) {
            context.signal.throwIfAborted();
            yield file;
          }
        }
      }
    } finally {
      await this.run(
        computer,
        ["rm", "-f", "--", listPath],
        {
          ...context,
          signal: AbortSignal.timeout(10_000),
        },
        10_000,
      );
    }
    if (code !== 0) throw new Error(stderr || "could not export computer workspace");
    reader.finish();
  }

  /** The caller quiesces the desktop browsers first, as for export. */
  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<void> {
    // One exec extracts a tar stream; see exportWorkspace. The stdin stream is held open
    // after the archive ends (see RawExec): the command is `tar -x`, which terminates on the
    // archive's own end-of-archive marker, so no end-of-stream signal is needed and v4-only
    // exec proxies (no stdin close-frame) keep reporting the exit status.
    const signal = context.signal;
    async function* archive(): AsyncIterable<Buffer> {
      for await (const file of files) {
        if (shouldSkipPortableWorkspaceFile(file.path)) continue;
        signal.throwIfAborted();
        workspacePath(WORKSPACE, file.path);
        yield* encodeTarEntry(normalizeWorkspacePath(file.path), file.content, file.executable);
      }
      yield TAR_END;
    }
    const result = await this.collect(
      computer,
      ["tar", "-x", "-C", WORKSPACE, "--no-same-owner", "-f", "-"],
      context,
      1024 * 1024,
      Readable.from(archive()),
      BULK_TRANSFER_TIMEOUT_MS,
      true,
    );
    if (result.code !== 0) {
      throw new Error(result.stderr.toString("utf8") || "could not import computer workspace");
    }
  }

  async run(
    computer: ComputerRef,
    command: string[],
    context: AdapterContext,
    timeoutMs = boundedSandboxCommandTimeoutMs(undefined),
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const result = await this.collect(
      computer,
      command,
      context,
      MAX_FILE_BYTES,
      undefined,
      timeoutMs,
    );
    return {
      code: result.code,
      stdout: result.stdout.toString("utf8"),
      stderr: result.stderr.toString("utf8"),
    };
  }

  async collect(
    computer: ComputerRef,
    command: string[],
    context: AdapterContext,
    maxOutputBytes: number,
    stdin?: Readable,
    timeoutMs = boundedSandboxCommandTimeoutMs(undefined),
    holdStdinOpen?: boolean,
  ): Promise<{ code: number; stdout: Buffer; stderr: Buffer }> {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let code = 1;
    for await (const event of this.exec(
      computer,
      withTimeout(command, timeoutMs),
      context.signal,
      timeoutMs,
      stdin,
      undefined,
      holdStdinOpen,
    )) {
      if (event.type === "exit") {
        code = event.code;
        continue;
      }
      outputBytes += event.data.byteLength;
      (event.type === "stdout" ? stdout : stderr).push(event.data);
      if (outputBytes > maxOutputBytes)
        throw new CommandOutputTooLargeError(
          `${this.label} command output is too large`,
          stdout.reduce((bytes, chunk) => bytes + chunk.byteLength, 0),
        );
    }
    return { code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
  }
}

function commandRequestArgv(request: CommandRequest, timeoutMs: number): string[] {
  const cwd = workspaceCwd(WORKSPACE, request.cwd);
  const environment = Object.entries({ ...COMPUTER_CACHE_ENV, ...request.env }).map(
    ([name, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
        throw new Error(`invalid environment name ${name}`);
      return `${name}=${value}`;
    },
  );
  return [
    "bash",
    "-c",
    'cd -- "$1" && shift && exec env "$@"',
    "rakazo-exec",
    cwd,
    ...environment,
    ...withTimeout(sandboxCommandArgv(request), timeoutMs),
  ];
}

function withTimeout(command: string[], timeoutMs: number): string[] {
  return [
    "timeout",
    "--signal=TERM",
    `--kill-after=${COMMAND_KILL_AFTER_MS / 1_000}s`,
    `${Math.max(1, Math.ceil(timeoutMs / 1_000))}s`,
    ...command,
  ];
}

const TAR_BLOCK = 512;
// Exec transports frame each stdin chunk; a whole large file can close the connection.
const TAR_BODY_CHUNK_BYTES = 256 * 1024;
const TAR_END = Buffer.alloc(TAR_BLOCK * 2);

function tarHeader(name: string, type: string, size: number, mode: number): Buffer {
  const header = Buffer.alloc(TAR_BLOCK);
  header.write(name, 0, 100, "utf8");
  header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.fill(0x20, 148, 156);
  header.write(type, 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

function* tarBody(content: Uint8Array): Iterable<Buffer> {
  for (let offset = 0; offset < content.byteLength; offset += TAR_BODY_CHUNK_BYTES) {
    const length = Math.min(TAR_BODY_CHUNK_BYTES, content.byteLength - offset);
    yield Buffer.from(content.buffer, content.byteOffset + offset, length);
  }
  const padding = (TAR_BLOCK - (content.byteLength % TAR_BLOCK)) % TAR_BLOCK;
  if (padding) yield Buffer.alloc(padding);
}

/** One regular file as ustar blocks, with a PAX path record when the name does not fit. */
export function* encodeTarEntry(
  name: string,
  content: Uint8Array,
  executable?: boolean,
): Iterable<Buffer> {
  if (Buffer.byteLength(name) > 100 || /[^\x20-\x7e]/.test(name)) {
    const body = paxRecord("path", name);
    yield tarHeader("PaxHeader", "x", body.byteLength, 0o644);
    yield* tarBody(body);
  }
  yield tarHeader(name, "0", content.byteLength, executable ? 0o700 : 0o600);
  yield* tarBody(content);
}

function paxRecord(key: string, value: string): Buffer {
  const rest = Buffer.from(` ${key}=${value}\n`);
  let length = rest.byteLength + 1;
  while (String(length).length + rest.byteLength !== length) {
    length = String(length).length + rest.byteLength;
  }
  return Buffer.concat([Buffer.from(String(length)), rest]);
}

/** Incremental reader for the regular files in a ustar/PAX stream. */
export class TarReader {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private chunkIndex = 0;
  private chunkOffset = 0;
  private pending:
    | { name: string; mode: number; size: number; kind: "file" | "pax" | "skip" }
    | undefined;
  private paxPath: string | undefined;
  private ended = false;

  constructor(private readonly maxFileBytes: number) {}

  push(chunk: Buffer): PortableFile[] {
    if (this.ended) return [];
    if (chunk.byteLength) {
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.byteLength;
    }
    const files: PortableFile[] = [];
    while (!this.ended) {
      if (!this.pending) {
        if (this.bufferedBytes < TAR_BLOCK) break;
        const header = this.read(TAR_BLOCK);
        if (header.every((byte) => byte === 0)) {
          this.ended = true;
          this.chunks = [];
          this.bufferedBytes = 0;
          break;
        }
        this.pending = this.parseHeader(header);
      }
      const { size } = this.pending;
      const padded = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
      if (this.bufferedBytes < padded) break;
      const body = this.read(size);
      this.read(padded - size);
      const { kind, name, mode } = this.pending;
      this.pending = undefined;
      if (kind === "pax") this.paxPath = parsePaxPath(body) ?? this.paxPath;
      else if (kind === "file") {
        files.push({
          path: normalizeWorkspacePath(name),
          content: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
          ...((mode & 0o111) !== 0 ? { executable: true } : {}),
        });
      }
    }
    return files;
  }

  /** Copy each archive byte once, rather than recopying a growing file on every packet. */
  private read(size: number): Buffer {
    const result = Buffer.allocUnsafe(size);
    let written = 0;
    while (written < size) {
      const chunk = this.chunks[this.chunkIndex]!;
      const count = Math.min(size - written, chunk.byteLength - this.chunkOffset);
      chunk.copy(result, written, this.chunkOffset, this.chunkOffset + count);
      written += count;
      this.chunkOffset += count;
      if (this.chunkOffset === chunk.byteLength) {
        this.chunkIndex += 1;
        this.chunkOffset = 0;
      }
    }
    this.bufferedBytes -= size;
    if (this.chunkIndex) {
      this.chunks = this.chunks.slice(this.chunkIndex);
      this.chunkIndex = 0;
    }
    return result;
  }

  finish(): void {
    if (this.pending) throw new Error("workspace archive ended inside a file");
  }

  private parseHeader(header: Buffer) {
    const field = (start: number, length: number) =>
      header.toString("utf8", start, start + length).replace(/\0.*$/s, "");
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const mode = Number.parseInt(field(100, 8).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("invalid workspace archive");
    const type = field(156, 1) || "0";
    const prefix = field(345, 155);
    const base = field(0, 100);
    const name = this.paxPath ?? (prefix ? `${prefix}/${base}` : base);
    if (type === "x") return { name, mode, size, kind: "pax" as const };
    if (type !== "0") return { name, mode, size, kind: "skip" as const };
    this.paxPath = undefined;
    if (size > this.maxFileBytes) throw new SandboxFileTooLargeError(this.maxFileBytes);
    return { name, mode, size, kind: "file" as const };
  }
}

function parsePaxPath(body: Buffer): string | undefined {
  let offset = 0;
  while (offset < body.byteLength) {
    const space = body.indexOf(0x20, offset);
    if (space < 0) return undefined;
    const length = Number(body.toString("utf8", offset, space));
    if (!Number.isSafeInteger(length) || length <= 0) return undefined;
    const record = body.toString("utf8", space + 1, offset + length - 1);
    if (record.startsWith("path=")) return record.slice(5);
    offset += length;
  }
  return undefined;
}
