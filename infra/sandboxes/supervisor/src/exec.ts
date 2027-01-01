import { randomUUID } from "node:crypto";
import { deadlineSignal, withAbort } from "@rakazo/core";
import { BoundedCommandOutput } from "@rakazo/core/node/sandbox-command";
import type Docker from "dockerode";
import type { z } from "zod";
import { warnNearLimits } from "./computer-limits.js";
import type { computerActionSchema, DockerStreamChunk } from "./supervisor-logic.js";
import {
  containerActionSteps,
  createDockerStreamDemuxer,
  demuxDockerStream,
  parseObservation,
  sandboxCommandTimedOut,
  sandboxTimeoutCommand,
  splitDockerStream,
} from "./supervisor-logic.js";

// Each UTF-16 unit encodes to at most three UTF-8 bytes. Leave room for the marker and timeout note.
const STREAM_OUTPUT_HALF_CHARS = Math.floor((1024 * 1024 - 128) / 6);

// Match the adapter's 16 MiB response budget, with room for Docker frame headers.
const DEFAULT_OUTPUT_BYTES = 17 * 1024 * 1024;
const FILE_TIMEOUT_MS = 30_000;

interface ContainerCommandOptions {
  maxOutputBytes?: number;
  workingDir?: string;
  env?: string[];
  timeoutMs?: number;
  /** Return stdout as bytes, for output that is passed on without being read. */
  keepStdoutBytes?: boolean;
  signal?: AbortSignal;
  /** Written to stdin without closing it; requires `signal`, whose abort closes stdin. */
  stdin?: string;
  /** File writes need EOF before the helper can finish. */
  fileInput?: Buffer;
  /** Live output, including the timeout note. A pending callback holds the Docker reader. */
  onOutput?: (chunk: DockerStreamChunk) => void | Promise<void>;
}

export interface ContainerCommandResult {
  stdout: string;
  stderr: string;
  code: number;
  /** Set instead of `stdout` with `keepStdoutBytes`. */
  stdoutBytes?: Buffer<ArrayBuffer>;
}

export async function runContainerCommand(
  container: Docker.Container,
  argv: string[],
  options: ContainerCommandOptions = {},
): Promise<ContainerCommandResult> {
  try {
    const result = await execContainerCommand(container, argv, options);
    if (result.code !== 0) warnNearLimits(container);
    return result;
  } catch (error) {
    warnNearLimits(container);
    throw error;
  }
}

async function execContainerCommand(
  container: Docker.Container,
  argv: string[],
  options: ContainerCommandOptions = {},
): Promise<ContainerCommandResult> {
  if (options.stdin !== undefined && !options.signal) throw new Error("stdin requires a signal");
  const { onOutput, signal } = options;
  signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs;
  const completionMarker = timeoutMs
    ? `/tmp/rakazo-command-${randomUUID()}.completed-124`
    : undefined;
  const command =
    completionMarker && timeoutMs !== undefined
      ? sandboxTimeoutCommand(argv, timeoutMs, completionMarker)
      : argv;
  const exec = await container.exec({
    Cmd: command,
    abortSignal: signal,
    AttachStdout: true,
    AttachStderr: true,
    ...(options.signal ? { AttachStdin: true } : {}),
    WorkingDir: options.workingDir ?? "/home/rakazo",
    Env: options.env ?? [
      "DISPLAY=:1",
      "HOME=/home/rakazo",
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    ],
  });
  signal?.throwIfAborted();
  const stream = await exec.start({ hijack: true, stdin: Boolean(signal), abortSignal: signal });
  const onAbort = () => stream.destroy();
  signal?.addEventListener("abort", onAbort, { once: true });
  let output: { stdout: string; stderr: string; stdoutBytes?: Buffer<ArrayBuffer> };
  try {
    if (signal?.aborted) {
      onAbort();
      signal.throwIfAborted();
    }
    if (options.fileInput !== undefined) stream.end(options.fileInput);
    else if (options.stdin !== undefined) stream.write(options.stdin);
    if (onOutput) {
      const captured = {
        stdout: new BoundedCommandOutput(STREAM_OUTPUT_HALF_CHARS),
        stderr: new BoundedCommandOutput(STREAM_OUTPUT_HALF_CHARS),
      };
      const demuxer = createDockerStreamDemuxer();
      const emit = async (pieces: DockerStreamChunk[]) => {
        for (const piece of pieces) {
          if (!piece.data) continue;
          captured[piece.stream].append(piece.data);
          await onOutput(piece);
        }
      };
      for await (const chunk of stream) {
        await emit(demuxer.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      }
      await emit(demuxer.finish());
      output = { stdout: captured.stdout.text(), stderr: captured.stderr.text() };
    } else {
      const chunks: Buffer[] = [];
      let remaining = options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES;
      for await (const chunk of stream) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        remaining -= bytes.length;
        if (remaining < 0) {
          stream.destroy();
          throw new Error("Computer command output exceeds the byte limit");
        }
        chunks.push(bytes);
      }
      const bytes = Buffer.concat(chunks);
      if (options.keepStdoutBytes) {
        const split = splitDockerStream(bytes);
        output = { stdout: "", stderr: split.stderr.toString("utf8"), stdoutBytes: split.stdout };
      } else {
        output = demuxDockerStream(bytes);
      }
    }
    // A destroyed stream can end without an error.
    signal?.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  const inspect = await exec.inspect({ abortSignal: signal });
  signal?.throwIfAborted();
  const code = inspect.ExitCode ?? 0;
  const completedWithExit124 =
    code === 124 && completionMarker
      ? await consumeCompletionMarker(container, completionMarker, signal)
      : false;
  const timedOut = sandboxCommandTimedOut(code, completedWithExit124);
  if (timedOut) {
    const separator = output.stderr && !output.stderr.endsWith("\n") ? "\n" : "";
    const note = `${separator}command timed out after ${timeoutMs} ms\n`;
    await onOutput?.({ stream: "stderr", data: note });
    output.stderr += note;
  }
  return { ...output, code };
}

async function consumeCompletionMarker(
  container: Docker.Container,
  marker: string,
  signal?: AbortSignal,
) {
  const result = await runContainerCommand(
    container,
    ["sh", "-c", 'if [ -f "$0" ]; then rm -f "$0"; exit 0; fi; exit 1', marker],
    { signal },
  );
  return result.code === 0;
}

export async function applyContainerActions(
  container: Docker.Container,
  actions: Array<z.infer<typeof computerActionSchema>>,
  display = ":1",
  browserProfile?: string,
) {
  const script = [
    "import json, subprocess, sys, time",
    "for step in json.loads(sys.argv[1]):",
    "  if 'waitMs' in step: time.sleep(step['waitMs'] / 1000)",
    "  else:",
    "    result = subprocess.run(step['argv'])",
    "    if result.returncode: sys.exit(result.returncode)",
  ].join("\n");
  const result = await runContainerCommand(container, [
    "/usr/bin/python3",
    "-I",
    "-c",
    script,
    JSON.stringify(containerActionSteps(actions, display, browserProfile)),
  ]);
  if (result.code !== 0) throw new Error(result.stderr || "computer action failed");
}

export async function observeContainer(container: Docker.Container, display = ":1") {
  const command = [
    "set -e",
    `export DISPLAY=${display}`,
    'printf "GEOM %s\\n" "$(xdotool getdisplaygeometry 2>/dev/null || echo 1280 800)"',
    'printf "CURSOR %s\\n" "$(xdotool getmouselocation --shell 2>/dev/null | tr "\\n" " " || true)"',
    'wid="$(xdotool getactivewindow 2>/dev/null || true)"',
    'printf "WINDOW %s\\n" "$wid"',
    'printf "TITLE %s\\n" "$(test -n "$wid" && xdotool getwindowname "$wid" 2>/dev/null || true)"',
    'printf "IMAGE "',
    "import -window root png:- 2>/dev/null | base64 -w0",
    'printf "\\n"',
  ].join("; ");
  const result = await runContainerCommand(container, ["bash", "-lc", command]);
  if (result.code !== 0) throw new Error(result.stderr || "screen capture failed");
  return parseObservation(result.stdout);
}

export function runFileHelper(
  container: Docker.Container,
  script: string,
  args: string[],
  signal: AbortSignal,
  options: { fileInput?: Buffer; maxOutputBytes?: number; keepStdoutBytes?: boolean } = {},
) {
  const deadline = deadlineSignal(FILE_TIMEOUT_MS + 2_000, signal);
  const result = runContainerCommand(container, ["/usr/bin/python3", "-I", "-c", script, ...args], {
    ...options,
    timeoutMs: FILE_TIMEOUT_MS,
    signal: deadline,
  });
  return withAbort(result, deadline);
}

export async function writeContainerFile(
  container: Docker.Container,
  target: string,
  content: Buffer,
  signal: AbortSignal,
  executable = false,
): Promise<void> {
  const script = [
    "import os, sys",
    "target = sys.argv[1]",
    "os.makedirs(os.path.dirname(target), exist_ok=True)",
    "with open(target, 'wb') as f: f.write(sys.stdin.buffer.read())",
    `os.chmod(target, ${executable ? "0o700" : "0o600"})`,
  ].join("\n");
  const result = await runFileHelper(container, script, [target], signal, {
    fileInput: content,
    maxOutputBytes: 64 * 1024,
  });
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || "file write failed");
}

export function readContainerFile(
  container: Docker.Container,
  target: string,
  limit: number,
  signal: AbortSignal,
) {
  // The helper writes the whole JSON answer, so a large file never becomes a string here.
  const script = [
    "import base64, sys",
    "target, limit = sys.argv[1], int(sys.argv[2])",
    "with open(target, 'rb') as source:",
    "  content = source.read(limit + 1)",
    "if len(content) > limit: sys.exit(42)",
    "for part in (b'{\"content\":\"', base64.b64encode(content), b'\"}'): sys.stdout.buffer.write(part)",
  ].join("\n");
  return runFileHelper(container, script, [target, String(limit)], signal, {
    maxOutputBytes: Math.ceil(limit / 3) * 4 + 1024 * 1024,
    keepStdoutBytes: true,
  });
}
