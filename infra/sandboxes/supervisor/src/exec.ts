import { randomUUID } from "node:crypto";
import { BoundedCommandOutput } from "@autobots/core/node/sandbox-command";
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
} from "./supervisor-logic.js";

// Each UTF-16 unit encodes to at most three UTF-8 bytes. Leave room for the marker and timeout note.
const STREAM_OUTPUT_HALF_CHARS = Math.floor((1024 * 1024 - 128) / 6);

interface ContainerCommandOptions {
  workingDir?: string;
  env?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Written to stdin without closing it; requires `signal`, whose abort closes stdin. */
  stdin?: string;
  /** Live output, including the timeout note. A pending callback holds the Docker reader. */
  onOutput?: (chunk: DockerStreamChunk) => void | Promise<void>;
}

export async function runContainerCommand(
  container: Docker.Container,
  argv: string[],
  options: ContainerCommandOptions = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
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
): Promise<{ stdout: string; stderr: string; code: number }> {
  if (options.stdin !== undefined && !options.signal) throw new Error("stdin requires a signal");
  options.signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs;
  const completionMarker = timeoutMs
    ? `/tmp/autobots-command-${randomUUID()}.completed-124`
    : undefined;
  const command =
    completionMarker && timeoutMs !== undefined
      ? sandboxTimeoutCommand(argv, timeoutMs, completionMarker)
      : argv;
  const exec = await container.exec({
    Cmd: command,
    AttachStdout: true,
    AttachStderr: true,
    ...(options.signal ? { AttachStdin: true } : {}),
    WorkingDir: options.workingDir ?? "/home/autobots",
    Env: options.env ?? [
      "DISPLAY=:1",
      "HOME=/home/autobots",
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    ],
  });
  options.signal?.throwIfAborted();
  const stream = await exec.start({ hijack: true, stdin: Boolean(options.signal) });
  if (options.stdin !== undefined) stream.write(options.stdin);
  const { onOutput, signal } = options;
  const onAbort = () => stream.destroy();
  signal?.addEventListener("abort", onAbort, { once: true });
  let output: { stdout: string; stderr: string };
  try {
    if (signal?.aborted) {
      onAbort();
      signal.throwIfAborted();
    }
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
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      output = demuxDockerStream(Buffer.concat(chunks));
    }
    // A destroyed stream can end without an error.
    signal?.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  const inspect = await exec.inspect();
  const code = inspect.ExitCode ?? 0;
  const completedWithExit124 =
    code === 124 && completionMarker
      ? await consumeCompletionMarker(container, completionMarker)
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

async function consumeCompletionMarker(container: Docker.Container, marker: string) {
  const result = await runContainerCommand(container, [
    "sh",
    "-c",
    'if [ -f "$0" ]; then rm -f "$0"; exit 0; fi; exit 1',
    marker,
  ]);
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
    "python3",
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

export async function writeContainerFile(
  container: Docker.Container,
  target: string,
  content: Buffer,
  executable = false,
): Promise<void> {
  try {
    await writeFileInContainer(container, target, content, executable);
  } catch (error) {
    warnNearLimits(container);
    throw error;
  }
}

async function writeFileInContainer(
  container: Docker.Container,
  target: string,
  content: Buffer,
  executable: boolean,
): Promise<void> {
  const script = [
    "import os, sys",
    "target = sys.argv[1]",
    "os.makedirs(os.path.dirname(target), exist_ok=True)",
    "with open(target, 'wb') as f: f.write(sys.stdin.buffer.read())",
    `os.chmod(target, ${executable ? "0o700" : "0o600"})`,
  ].join("\n");
  const exec = await container.exec({
    Cmd: ["python3", "-c", script, target],
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    WorkingDir: "/home/autobots",
    Env: ["HOME=/home/autobots"],
  });
  const stream = await exec.start({ hijack: true, stdin: true });
  const chunks: Buffer[] = [];
  stream.on("data", (data: Buffer) => chunks.push(data));
  stream.end(content);
  await new Promise<void>((resolve, reject) => {
    stream.on("end", resolve);
    stream.on("error", reject);
  });
  const inspect = await exec.inspect();
  if ((inspect.ExitCode ?? 0) !== 0) {
    const output = demuxDockerStream(Buffer.concat(chunks));
    throw new Error(output.stderr || output.stdout || "file write failed");
  }
}
