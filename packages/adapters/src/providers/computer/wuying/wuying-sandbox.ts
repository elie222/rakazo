import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  AdapterContext,
  CommandRequest,
  ComputerAction,
  ComputerActionRequest,
  ComputerFileEntry,
  ComputerInput,
  ComputerObservation,
  ComputerRef,
  ControlLeaseRef,
  PortableFile,
  ProcessEvent,
  SandboxDestroyOptions,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
  WorkspaceDirectoryRequest,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import {
  SandboxFileTooLargeError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import { abortableDelay, deadlineSignal, requestDeadline, retry, withAbort } from "@rakazo/core";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { bestEffort } from "@rakazo/logging";
import {
  isSandboxNotFoundError,
  SandboxConnectionRequiredError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import {
  boundedComputerActions,
  computerObservation,
  WorkspacePathError,
} from "../../../computers/screens/computer-support.js";
import { normalizeDesktopWorkspacePath } from "../../../computers/screens/desktop-sandbox-paths.js";
import { shouldSkipPortableWorkspaceFile } from "../../../storage/workspace-save-policy.js";
import { lanes, writeBytes } from "./wuying-files.js";
import type { WuyingDesktopTools } from "./wuying-mcp.js";
import {
  detectWuyingPlatform,
  SHARED_WORK_TIMEOUT_MS,
  WuyingToolError,
  wuyingGateway,
} from "./wuying-mcp.js";
import type { WuyingControlPlane } from "./wuying-openapi.js";
import { WuyingOpenApi } from "./wuying-openapi.js";
import type { WuyingLaunch, WuyingPlatform } from "./wuying-platform.js";

// Wuying reports a desktop Running while it is still starting the gateway inside it.
const GATEWAY_START_WAIT_MS = 180_000;
const GATEWAY_WAIT_MS = 30_000;
const GATEWAY_POLL_MS = 3_000;
const START_TIMEOUT_MS = 180_000;
const STOP_TIMEOUT_MS = 120_000;
const POLL_MS = 3_000;
// The gateway's response budget: reads of at most 32 KiB, command output of at most 16 KiB and
// commands of at most one minute per call. A foreground command stops short of that minute, so
// the gateway's own timeout answers before the MCP client's 60-second one closes the connection.
const READ_CHUNK_BYTES = 32 * 1024;
/** Reads in flight at once: one piece a call makes a file a round trip per 32 KiB otherwise. */
const READ_PARALLEL = 8;
/** Files a save reads ahead of its caller, and the most bytes it holds for them. */
const READ_AHEAD_FILES = 8;
const READ_AHEAD_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const LIST_LIMIT = 1_000;
const OUTPUT_LIMIT = 16 * 1024;
/** Written in pieces, a file can be larger than one read allows; above any attachment limit. */
const MAX_WRITE_BYTES = 128 * 1024 * 1024;
const MAX_COMMAND_MS = 50_000;
const RUN_POLL_MS = 1_000;
/** A command still running after this long is looked at less often: its rounds add up. */
const RUN_POLL_SLOW_AFTER_MS = 30_000;
const RUN_POLL_SLOW_MS = 3_000;
/** Output a background command may stream per stream before the rest is dropped. */
const MAX_STREAM_BYTES = 8 * 1024 * 1024;
const HOME_KEY = /^[A-Za-z0-9_-]+$/;
/**
 * The gateway reports no executable bit, and Windows has none, so each home records which of its
 * files carry one.
 */
const EXECUTABLES_FILE = ".rakazo-executables.json";

export interface WuyingSandboxOptions {
  accessKeyId: string;
  accessKeySecret: string;
  regionId?: string;
  desktopId: string;
  endUserId: string;
  /**
   * A gateway of the deployment's own, such as the one MindCenter shares, and its bearer token.
   * Without both, Wuying's gateway is used with a token issued for the end user.
   */
  mcpUrl?: string;
  mcpToken?: string;
  /** Whether another running computer still uses this desktop. */
  referenceInUse?: (computer: ComputerRef) => Promise<boolean>;
}

export function describeWuyingSandbox() {
  return {
    id: "wuying",
    contractVersion: "1",
    adapterVersion: "0.1.0",
    capabilities: {
      graphical: true,
      pty: false,
      snapshots: false,
      takeover: true,
      persistentHome: true,
      multiScreen: false,
    },
  };
}

interface ScreenScale {
  x: number;
  y: number;
}

interface PointerDown {
  x: number;
  y: number;
  button: "left" | "right";
}

/**
 * A bot computer on one Wuying cloud desktop. The ECD control plane powers it on and off and
 * issues screen logins; commands, files, screen and input go through the desktop's MCP gateway.
 * The desktop's disk persists, so each computer's home is a folder under the user's home folder.
 * The desktop runs Windows or Linux; what differs between them is its `WuyingPlatform`.
 */
export class WuyingSandboxProvider implements SandboxProvider {
  private platform?: Promise<WuyingPlatform>;
  private platformKnown = false;
  private readonly scales = new Map<string, ScreenScale>();
  private readonly pointers = new Map<string, PointerDown>();
  /** Shared by every read of this desktop, so a save and a download together stay within it. */
  private readonly reading = lanes(READ_PARALLEL);
  /** How to stop each background command still running, by the run that started it. */
  private readonly runWork = new Map<string, Set<(signal: AbortSignal) => Promise<void>>>();

  constructor(
    private readonly options: Pick<
      WuyingSandboxOptions,
      "desktopId" | "endUserId" | "referenceInUse"
    > & {
      regionId: string;
    },
    private readonly control: WuyingControlPlane,
    private readonly tools: WuyingDesktopTools,
  ) {}

  static fromOptions(options: WuyingSandboxOptions) {
    const regionId = options.regionId?.trim() || "cn-hangzhou";
    const control = new WuyingOpenApi({
      accessKeyId: options.accessKeyId,
      accessKeySecret: options.accessKeySecret,
      regionId,
    });
    return new WuyingSandboxProvider(
      {
        desktopId: options.desktopId,
        endUserId: options.endUserId,
        regionId,
        referenceInUse: options.referenceInUse,
      },
      control,
      wuyingGateway(options, control),
    );
  }

  describe() {
    return describeWuyingSandbox();
  }

  billsWhileRunning() {
    return true;
  }

  async provision(
    request: { botId: string; homePath: string; providerRef?: string },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    if (!HOME_KEY.test(request.botId)) throw new Error("computer home key is not portable");
    const started = await this.ensureRunning(context.signal);
    await this.waitForGateway(started ? GATEWAY_START_WAIT_MS : GATEWAY_WAIT_MS, context.signal);
    const home = await this.home(request.botId, context.signal);
    const existed = await this.exists(home, context.signal);
    return {
      id: this.options.desktopId,
      botId: request.botId,
      kind: "wuying",
      providerRef: this.options.desktopId,
      // A reference to another desktop (the configured one changed) starts over in this one.
      fresh:
        !existed ||
        (request.providerRef !== undefined && request.providerRef !== this.options.desktopId),
      started,
    };
  }

  /** Every command, short or long, ends with its execute call, so nothing outlives a run. */
  async inspectBackgroundWork(): Promise<"idle"> {
    return "idle";
  }

  async cancelRunWork(
    _computer: ComputerRef,
    _computerId: string,
    runId: string,
    context: AdapterContext,
  ) {
    const stops = this.runWork.get(runId);
    if (!stops) return;
    await Promise.all([...stops].map((stop) => stop(context.signal)));
  }

  ownsReference(computer: Pick<ComputerRef, "kind" | "providerRef">) {
    return computer.kind === "wuying" && computer.providerRef === this.options.desktopId;
  }

  async isRunning(computer: ComputerRef, context: AdapterContext) {
    if (computer.providerRef !== this.options.desktopId) return false;
    return (await this.desktopStatus(context.signal)) === "Running";
  }

  async isStopped(computer: ComputerRef, context: AdapterContext) {
    if (computer.providerRef !== this.options.desktopId) return false;
    return (await this.desktopStatus(context.signal)) === "Stopped";
  }

  async prepare(computer: ComputerRef, context: AdapterContext) {
    await this.mkdirs(await this.home(computer.botId, context.signal), context.signal);
  }

  async environment(computer: ComputerRef, context: AdapterContext) {
    const desktop = await this.desktop(context.signal);
    const home = await this.home(computer.botId, context.signal);
    return {
      platform: desktop.os,
      home,
      shell: desktop.shell,
    };
  }

  async workspaceDirectories(
    computer: ComputerRef,
    request: WorkspaceDirectoryRequest,
    context: AdapterContext,
  ): Promise<string[]> {
    if (request.action === "ensure") {
      // Folders of one depth together: one after another, each is seconds through the
      // gateway. Shallower ones first, so none is asked for before the folder above it.
      const depth = (directory: string) => directory.split("/").filter(Boolean).length;
      for (const level of new Set(request.paths.map(depth).sort((a, b) => a - b))) {
        await Promise.all(
          request.paths
            .filter((directory) => depth(directory) === level)
            .map(async (directory) =>
              this.mkdirs(await this.target(computer, directory, context.signal), context.signal),
            ),
        );
      }
      return [];
    }
    if (request.action === "list") {
      // Independent roots. A missing root is empty, so neither needs an fs_info round trip.
      const roots = await Promise.all(
        ["bots", ".browser-profiles"].map(async (parent) => {
          const directory = await this.target(computer, parent, context.signal);
          const entries = await this.list(directory, context.signal).catch((error: unknown) => {
            if (error instanceof WuyingToolError && error.code === "not_found") return [];
            throw error;
          });
          return entries.map((entry) => `${parent}/${entry.name}`);
        }),
      );
      return roots.flat();
    }
    const { parent, names } = request;
    if (parent !== "bots" && parent !== ".browser-profiles")
      throw new WorkspacePathError("Path escapes the computer workspace");
    const pattern = parent === "bots" ? /^[A-Za-z0-9_-]+$/ : /^chromium-bot-[0-9a-f]{32}$/;
    if (names.some((name) => !pattern.test(name)))
      throw new WorkspacePathError("Path escapes the computer workspace");
    const desktop = await this.desktop(context.signal);
    const directory = await this.target(computer, parent, context.signal);
    if (!(await this.exists(directory, context.signal))) return [];
    for (const name of names) {
      await this.tools.call(
        "fs_delete",
        { path: desktop.join(directory, name), recursive: true },
        context.signal,
      );
    }
    return [];
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const { program, args, env } = (await this.desktop(context.signal)).command(request);
    const cwd = request.cwd
      ? await this.target(computer, request.cwd, context.signal)
      : await this.home(computer.botId, context.signal);
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    if (timeoutMs > MAX_COMMAND_MS) {
      yield* this.executeInBackground({ program, args, cwd, env, timeoutMs }, context);
      return;
    }
    await this.mkdirs(cwd, context.signal);
    const { data } = await this.tools.call(
      "process_exec",
      {
        program,
        args,
        cwd,
        env,
        output_limit: OUTPUT_LIMIT,
        timeout_ms: timeoutMs,
      },
      context.signal,
    );
    const result = data as {
      stdout?: string;
      stderr?: string;
      exit_code?: number | null;
      status?: string;
      truncated?: boolean;
    };
    if (result.stdout) yield { type: "stdout", data: result.stdout };
    if (result.stderr) yield { type: "stderr", data: result.stderr };
    if (result.truncated) yield { type: "stderr", data: "\n[output truncated at 16 KiB]\n" };
    if (result.status === "timed_out" || result.status === "timeout") {
      yield { type: "stderr", data: "command timed out" };
      yield { type: "exit", code: 124 };
      return;
    }
    yield { type: "exit", code: typeof result.exit_code === "number" ? result.exit_code : 1 };
  }

  /**
   * A command allowed more than the gateway's one-minute call runs detached: its output goes to
   * files that are read back every second, which also streams it while it runs.
   */
  private async *executeInBackground(
    command: {
      program: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
      timeoutMs: number;
    },
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const { runId } = context;
    const desktop = await this.desktop(context.signal);
    const dir = this.runDir(desktop);
    const paths = {
      dir,
      cwd: command.cwd,
      out: desktop.join(dir, "stdout"),
      err: desktop.join(dir, "stderr"),
      exit: desktop.join(dir, "exit"),
    };
    const launch = desktop.background(command.program, command.args, paths);
    const cancelled = new AbortController();
    const parent = AbortSignal.any([context.signal, cancelled.signal]);
    let deadline: ReturnType<typeof requestDeadline> | undefined;
    let appId: string | undefined;
    let exitCode: number | undefined;
    let stopping: Promise<void> | undefined;
    const stop = async () => {
      if (!appId || exitCode !== undefined) return;
      // The launcher and the process it started may each outlive the other.
      const cleanup = deadlineSignal(15_000);
      await Promise.all([
        bestEffort(
          "stop the launcher",
          this.tools.call("app_stop", { app_id: appId, force: true }, cleanup),
        ),
        launch.stop && bestEffort("stop the command", this.script(launch.stop, cleanup)),
      ]);
    };
    const stopOnce = () => (stopping ??= stop());
    const cancel = (signal: AbortSignal) => {
      cancelled.abort();
      return appId ? withAbort(stopOnce(), signal) : Promise.resolve();
    };
    if (runId) {
      const stops = this.runWork.get(runId) ?? new Set();
      stops.add(cancel);
      this.runWork.set(runId, stops);
    }
    try {
      // Let both folder requests settle before removing a partially prepared run.
      const folders = await Promise.allSettled([
        this.mkdirs(command.cwd, parent),
        this.mkdirs(dir, parent),
      ]);
      const failed = folders.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      appId = await this.start(
        desktop,
        dir,
        launch,
        { cwd: command.cwd, env: command.env },
        parent,
      );
      if (!appId) throw new SandboxUnresponsiveError("The computer did not start the command");
      const startedAt = Date.now();
      deadline = requestDeadline(command.timeoutMs, "command timed out", parent);
      const { signal } = deadline;
      // A consumer may be busy handling a yielded event when the deadline expires.
      signal.addEventListener("abort", stopOnce, { once: true });
      const stream = (path: string) => ({
        path,
        offset: 0,
        decoder: new TextDecoder(),
        more: false,
        done: false,
      });
      const out = stream(paths.out);
      const err = stream(paths.err);
      const checkExit = async () => {
        const { bytes } = await this.readChunk(paths.exit, 0, signal);
        if (!bytes.length) return;
        // A stalled output read must not turn a completed render into a timeout or stop it.
        const code = Number.parseInt(bytes.toString("utf8"), 10);
        exitCode = Number.isSafeInteger(code) ? code : 1;
      };
      const read = async (source: typeof out, final: boolean) => {
        if (source.done) return "";
        const { bytes, more } = await this.readChunk(source.path, source.offset, signal);
        source.offset += bytes.length;
        source.more = more && source.offset < MAX_STREAM_BYTES;
        source.done = source.offset >= MAX_STREAM_BYTES || (final && !source.more);
        return source.decoder.decode(bytes, { stream: !source.done });
      };
      while (exitCode === undefined || !out.done || !err.done) {
        signal.throwIfAborted();
        // One piece per stream keeps a busy renderer from starving stderr or its exit check.
        // Reads made alongside the exit check may predate its last output. Drain once more.
        const final = exitCode !== undefined;
        const [, stdout, stderr] = await withAbort(
          Promise.all([final ? undefined : checkExit(), read(out, final), read(err, final)]),
          signal,
        );
        if (stdout) yield { type: "stdout", data: stdout };
        signal.throwIfAborted();
        if (stderr) yield { type: "stderr", data: stderr };
        signal.throwIfAborted();
        if (exitCode !== undefined || out.more || err.more) continue;
        const slow = Date.now() - startedAt >= RUN_POLL_SLOW_AFTER_MS;
        await sleep(slow ? RUN_POLL_SLOW_MS : RUN_POLL_MS, undefined, { signal });
      }
      if (out.offset >= MAX_STREAM_BYTES || err.offset >= MAX_STREAM_BYTES)
        yield { type: "stderr", data: "\n[output truncated at 8 MiB]\n" };
      yield { type: "exit", code: exitCode };
    } catch (error) {
      parent.throwIfAborted();
      if (!deadline?.signal.aborted) throw error;
      if (exitCode === undefined) {
        await stopOnce();
        yield { type: "stderr", data: "command timed out" };
        yield { type: "exit", code: 124 };
      } else {
        yield { type: "stderr", data: "\n[output truncated at deadline]\n" };
        yield { type: "exit", code: exitCode };
      }
    } finally {
      deadline?.signal.removeEventListener("abort", stopOnce);
      // Stop any sibling reads before disposing the link to the parent.
      cancelled.abort();
      deadline?.dispose();
      if (runId) {
        const stops = this.runWork.get(runId);
        stops?.delete(cancel);
        if (stops?.size === 0) this.runWork.delete(runId);
      }
      await stopOnce();
      void bestEffort(
        "remove the command folder",
        this.tools.call("fs_delete", { path: dir, recursive: true }, deadlineSignal(15_000)),
      );
    }
  }

  /** Writes a launch's files into its run folder and starts its program out of sight. */
  private async start(
    desktop: WuyingPlatform,
    dir: string,
    launch: WuyingLaunch,
    options: { cwd?: string; env?: Record<string, string> },
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const writes = await Promise.allSettled(
      launch.files.map((file) =>
        this.tools.call(
          "fs_write",
          {
            path: desktop.join(dir, file.name),
            data: file.data,
            encoding: "utf8",
            overwrite: true,
          },
          signal,
        ),
      ),
    );
    const refused = writes.find((result) => result.status === "rejected");
    if (refused) throw refused.reason;
    signal.throwIfAborted();
    const { data } = await this.tools.call(
      "app_start",
      { program: launch.program, args: launch.args, ...options },
      signal,
    );
    return (data as { app_id?: string }).app_id;
  }

  /**
   * The gateway presses one key per call and releases it before the next, so a chord goes to
   * the desktop's own key sender, which marks the run folder once the keys are sent.
   */
  private async sendChord(chord: string, signal: AbortSignal) {
    const desktop = await this.desktop(signal);
    const dir = this.runDir(desktop);
    const done = desktop.join(dir, "done");
    await this.mkdirs(dir, signal);
    try {
      await this.start(desktop, dir, desktop.chord(chord, { dir, done }), {}, signal);
      const deadline = Date.now() + 10_000;
      while (!(await this.exists(done, signal))) {
        if (Date.now() >= deadline) throw new SandboxUnresponsiveError("The keys were not sent");
        await sleep(200, undefined, { signal });
      }
    } finally {
      await this.tools
        .call("fs_delete", { path: dir, recursive: true }, AbortSignal.timeout(15_000))
        .catch(() => undefined);
    }
  }

  /** Up to one gateway read of a file from an offset; a file not written yet reads as empty. */
  private async readChunk(path: string, offset: number, signal: AbortSignal) {
    const limit = Math.min(READ_CHUNK_BYTES, MAX_STREAM_BYTES - offset);
    // Only retry this offset. Replaying app_start could launch a second render.
    try {
      const { data } = await retry(
        () =>
          this.tools.call(
            "fs_read",
            { path, encoding: "base64", offset, max_bytes: limit },
            signal,
          ),
        {
          attempts: 2,
          delayMs: RUN_POLL_MS,
          retryable: (error) =>
            error instanceof SandboxUnresponsiveError ||
            (error instanceof WuyingToolError && error.code === undefined),
          signal,
        },
      );
      const read = data as { data?: string; truncated?: boolean; size?: number };
      const bytes = Buffer.from(read.data ?? "", "base64").subarray(0, limit);
      const more =
        bytes.length > 0 &&
        (read.truncated ??
          (read.size === undefined ? bytes.length === limit : offset + bytes.length < read.size));
      return { bytes, more };
    } catch (error) {
      if (error instanceof WuyingToolError && error.code === "not_found")
        return { bytes: Buffer.alloc(0), more: false };
      throw error;
    }
  }

  /**
   * The Web SDK in the app's own page draws the screen, so the session is a `wuying:` reference
   * the app turns into that page. The login code inside it works once and expires in minutes.
   */
  async connectScreen(
    computer: ComputerRef,
    _request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    if (computer.providerRef !== this.options.desktopId) return this.noScreen();
    const authCode = await this.control.authCode(this.options.endUserId, context.signal);
    const url = new URL("wuying://desktop");
    url.searchParams.set("desktop_id", this.options.desktopId);
    url.searchParams.set("region_id", this.options.regionId);
    url.searchParams.set("auth_code", authCode);
    return {
      url: url.toString(),
      singleUseSignIn: { screen: `${this.options.desktopId}:${this.options.regionId}` },
      mimeType: "text/html",
      close: async () => undefined,
    };
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    _lease: ControlLeaseRef,
    context: AdapterContext,
  ) {
    await this.apply(computer, input, context.signal);
  }

  async observe(computer: ComputerRef, context: AdapterContext): Promise<ComputerObservation> {
    const [capture, cursor, active] = await Promise.all([
      this.tools.call("screen_capture", {}, context.signal),
      this.tools.call("cursor_position", {}, context.signal).catch(() => undefined),
      this.tools.call("window_active", {}, context.signal).catch(() => undefined),
    ]);
    const image = capture.images[0];
    const info = capture.data as {
      image?: { width?: number; height?: number };
      source?: { width?: number; height?: number };
    };
    if (!image) throw new SandboxUnresponsiveError("The computer returned no screenshot");
    const width = info.image?.width ?? info.source?.width ?? 1;
    const height = info.image?.height ?? info.source?.height ?? 1;
    // The preview may be scaled down; actions arrive in its coordinates and map back here.
    const scale = {
      x: (info.source?.width ?? width) / width,
      y: (info.source?.height ?? height) / height,
    };
    this.scales.set(computer.providerRef, scale);
    const point = cursor?.data as { x?: number; y?: number } | undefined;
    const window = active?.data as { window_id?: string; title?: string } | undefined;
    return computerObservation(Uint8Array.from(Buffer.from(image.data, "base64")), {
      mimeType: image.mimeType === "image/png" ? "image/png" : "image/jpeg",
      width,
      height,
      ...(typeof point?.x === "number" && typeof point.y === "number"
        ? { cursor: { x: Math.round(point.x / scale.x), y: Math.round(point.y / scale.y) } }
        : {}),
      ...(window?.window_id
        ? {
            activeWindow: {
              id: window.window_id,
              ...(window.title ? { title: window.title } : {}),
            },
          }
        : {}),
    });
  }

  async act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    const actions = boundedComputerActions(request.actions);
    for (const action of actions) await this.apply(computer, action, context.signal);
    if (request.observe === false) return { completed: actions.length };
    if (request.settleMs) await sleep(Math.min(request.settleMs, 5_000), undefined, context);
    return { completed: actions.length, observation: await this.observe(computer, context) };
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const { os } = await this.desktop(context.signal);
    const relative = normalizeDesktopWorkspacePath(directory, os);
    const target = await this.target(computer, relative, context.signal);
    const [entries, executables] = await Promise.all([
      this.list(target, context.signal),
      this.executables(computer, context.signal),
    ]);
    return entries.flatMap((entry) => {
      if (!relative && entry.name === EXECUTABLES_FILE) return [];
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      return [
        {
          path,
          kind: entry.kind,
          size: entry.size,
          ...(entry.kind === "file" && executables.has(path) ? { executable: true } : {}),
        },
      ];
    });
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    const target = await this.target(computer, filePath, context.signal);
    // A caller that can hold more (an attachment) says so; others keep the default.
    const limit = options?.maxBytes ?? MAX_FILE_BYTES;
    // Pieces are copied into one buffer as they arrive, so a large file is held once, not three times.
    let out = Buffer.alloc(0);
    const place = (at: number, bytes: Buffer) => {
      const end = at + bytes.length;
      if (end > limit) throw new SandboxFileTooLargeError(limit);
      if (end > out.length) {
        const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(end, out.length * 2)));
        out.copy(grown);
        out = grown;
      }
      bytes.copy(out, at);
    };
    const piece = (offset: number, signal: AbortSignal) =>
      this.reading(signal, async () => {
        const { data } = await this.tools.call(
          "fs_read",
          { path: target, encoding: "base64", offset, max_bytes: READ_CHUNK_BYTES },
          signal,
        );
        const read = data as { data?: string; size?: number; truncated?: boolean };
        if ((read.size ?? 0) > limit) throw new SandboxFileTooLargeError(limit);
        const bytes = Buffer.from(read.data ?? "", "base64");
        place(offset, bytes);
        return { length: bytes.length, size: read.size ?? 0, more: read.truncated === true };
      });
    let last = await piece(0, context.signal);
    let offset = last.length;
    if (last.more && offset > 0 && last.size > offset) {
      // The size is known now, so the rest is asked for together rather than a piece a round trip.
      if (last.size > out.length) {
        const sized = Buffer.allocUnsafe(last.size);
        out.copy(sized, 0, 0, offset);
        out = sized;
      }
      // Keep at most one pending piece per lane. A second file can start as soon as a lane
      // frees up, even when the first file has thousands of pieces left.
      const size = last.size;
      const stop = new AbortController();
      const signal = AbortSignal.any([context.signal, stop.signal]);
      let next = offset;
      let end = size;
      const read = async () => {
        while (next < end) {
          const at = next;
          next += READ_CHUNK_BYTES;
          const chunk = await piece(at, signal);
          // A short piece or an early EOF invalidates anything beyond it. Keep the earliest
          // gap regardless of arrival order and fill from there once all lanes have stopped.
          if (
            at < end &&
            (!chunk.more || chunk.length < READ_CHUNK_BYTES || at + chunk.length >= size)
          ) {
            end = at + chunk.length;
            last = chunk;
          }
        }
      };
      const count = Math.ceil((size - offset) / READ_CHUNK_BYTES);
      await Promise.all(Array.from({ length: Math.min(READ_PARALLEL, count) }, read)).catch(
        (error: unknown) => {
          stop.abort();
          throw error;
        },
      );
      offset = end;
    }
    // A gateway that gave no size, or a file that grew meanwhile: read on to its end. The limit
    // is checked against what arrived too, since an answer can leave the file's size out.
    while (last.more && last.length > 0) {
      if (offset > limit) throw new SandboxFileTooLargeError(limit);
      last = await piece(offset, context.signal);
      offset += last.length;
    }
    if (offset > limit) throw new SandboxFileTooLargeError(limit);
    return new Uint8Array(out.buffer, out.byteOffset, offset);
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    if (file.content.byteLength > MAX_WRITE_BYTES)
      throw new SandboxFileTooLargeError(MAX_WRITE_BYTES);
    const desktop = await this.desktop(context.signal);
    const target = await this.target(computer, file.path, context.signal);
    await this.mkdirs(target.slice(0, target.lastIndexOf(desktop.separator)), context.signal);
    await writeBytes(
      this.tools,
      desktop,
      this.script.bind(this),
      target,
      file.content,
      context.signal,
    );
    const path = normalizeDesktopWorkspacePath(file.path, desktop.os);
    const executables = await this.executables(computer, context.signal);
    // Where files carry the bit, a new copy starts without it and a replaced one may keep it.
    if (desktop.setExecutable && (file.executable || executables.has(path)))
      await this.script(desktop.setExecutable(target, Boolean(file.executable)), context.signal);
    if (executables.has(path) === Boolean(file.executable)) return;
    if (file.executable) executables.add(path);
    else executables.delete(path);
    await this.tools.call(
      "fs_write",
      {
        path: await this.target(computer, EXECUTABLES_FILE, context.signal),
        data: JSON.stringify([...executables].sort()),
        encoding: "utf8",
        overwrite: true,
      },
      context.signal,
    );
  }

  /** Runs a short script in the desktop's own shell in one gateway call and returns its output. */
  private async script(text: string, signal: AbortSignal) {
    const { data } = await this.tools.call(
      "process_exec",
      {
        ...(await this.desktop(signal)).script(text),
        output_limit: OUTPUT_LIMIT,
        timeout_ms: 50_000,
      },
      signal,
    );
    const result = data as { stdout?: string; stderr?: string; exit_code?: number | null };
    if (result.exit_code !== 0)
      // The first line says what went wrong; the rest quotes the script.
      throw new Error(
        result.stderr?.trim().split(/\r?\n/)[0]?.slice(0, 200) ||
          "The computer could not finish writing the file",
      );
    return result.stdout ?? "";
  }

  private async executables(computer: ComputerRef, signal: AbortSignal) {
    const manifest = await this.target(computer, EXECUTABLES_FILE, signal);
    const { data } = await this.tools
      .call("fs_read", { path: manifest, encoding: "utf8", max_bytes: READ_CHUNK_BYTES }, signal)
      .catch((error: unknown) => {
        if (error instanceof WuyingToolError && error.code === "not_found") return { data: null };
        throw error;
      });
    if (!data) return new Set<string>();
    try {
      const parsed: unknown = JSON.parse((data as { data?: string }).data ?? "[]");
      return new Set(Array.isArray(parsed) ? parsed.filter((p) => typeof p === "string") : []);
    } catch {
      return new Set<string>();
    }
  }

  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ): AsyncIterable<PortableFile> {
    const files: ComputerFileEntry[] = [];
    let bytes = 0;
    const executables = await this.executables(computer, context.signal);
    const walk = async (relative: string) => {
      const directory = await this.target(computer, relative, context.signal);
      const entries = await this.list(
        directory,
        context.signal,
        () => new WorkspaceTooLargeError("files"),
      );
      for (const { name, kind, size } of entries) {
        if (!relative && name === EXECUTABLES_FILE) continue;
        const path = relative ? `${relative}/${name}` : name;
        // The same caches and dependency folders every other computer leaves out of a save.
        if (shouldSkipPortableWorkspaceFile(path, kind === "dir")) continue;
        if (kind === "dir") {
          await walk(path);
          continue;
        }
        if (size > MAX_FILE_BYTES) throw new WorkspaceTooLargeError("bytes");
        bytes += size;
        files.push({ path, kind, size, ...(executables.has(path) ? { executable: true } : {}) });
        if (limits && bytes > limits.maxBytes) throw new WorkspaceTooLargeError("bytes");
        if (limits && files.length > limits.maxFiles) throw new WorkspaceTooLargeError("files");
      }
    };
    await walk("");
    // Read ahead of the caller, several files at once, and handed over in the order listed.
    const ahead: { file: ComputerFileEntry; content: Promise<Uint8Array> }[] = [];
    let next = 0;
    let held = 0;
    const readNext = () => {
      const file = files[next];
      if (!file) return false;
      if (
        ahead.length > 0 &&
        (ahead.length >= READ_AHEAD_FILES || held + file.size > READ_AHEAD_BYTES)
      )
        return false;
      next += 1;
      held += file.size;
      const content = this.readFile(computer, file.path, context);
      // Reported when the caller reaches this file.
      content.catch(() => undefined);
      ahead.push({ file, content });
      return true;
    };
    for (;;) {
      while (readNext());
      const reading = ahead.shift();
      if (!reading) return;
      const content = await reading.content;
      held -= reading.file.size;
      yield {
        path: reading.file.path,
        content,
        ...(reading.file.executable ? { executable: true } : {}),
      };
    }
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ) {
    for await (const file of files) await this.writeFile(computer, file, context);
  }

  async snapshot(): Promise<never> {
    throw new Error("Snapshots are not available on Wuying computers");
  }

  /** Computers share the desktop, so it powers off only when the last one stops. */
  async stop(computer: ComputerRef, context: AdapterContext) {
    if (computer.providerRef !== this.options.desktopId) return;
    if (await this.options.referenceInUse?.(computer)) return;
    const status = await this.desktopStatus(context.signal);
    if (status === "Stopped" || status === null) return;
    if (status !== "Stopping")
      await this.control.stopDesktop(this.options.desktopId, context.signal);
    await this.waitFor("Stopped", STOP_TIMEOUT_MS, context.signal);
    this.clearDesktopSession();
    // A computer that started on the desktop while it powered off needs it back on.
    if (await this.options.referenceInUse?.(computer)) {
      await this.control.startDesktop(this.options.desktopId, context.signal);
      await this.waitFor("Running", START_TIMEOUT_MS, context.signal);
    }
  }

  private async statusForDeletion(
    computer: ComputerRef,
    signal: AbortSignal,
    requireRemoval: boolean,
  ) {
    if (computer.providerRef !== this.options.desktopId || !HOME_KEY.test(computer.botId)) {
      if (requireRemoval) throw new SandboxConnectionRequiredError();
      return null;
    }
    const status = await this.control
      .desktopStatus(this.options.desktopId, signal)
      .catch((error: unknown) => {
        if (isSandboxNotFoundError(error)) return null;
        throw error;
      });
    if (requireRemoval && status !== null && status !== "Running")
      throw new SandboxConnectionRequiredError("Start the Wuying desktop and try again");
    return status;
  }

  async assertDestroyConnection(computer: ComputerRef, signal: AbortSignal) {
    await this.statusForDeletion(computer, signal, true);
  }

  /** The desktop belongs to the account, so only this computer's home folder is removed. */
  async destroy(computer: ComputerRef, context: AdapterContext, options?: SandboxDestroyOptions) {
    const status = await this.statusForDeletion(
      computer,
      context.signal,
      options?.requireRemoval ?? false,
    );
    if (status !== "Running") return;
    const home = await this.home(computer.botId, context.signal);
    if (await this.exists(home, context.signal)) {
      await this.tools.call("fs_delete", { path: home, recursive: true }, context.signal);
    }
  }

  private noScreen(): ScreenSession {
    return { url: null, mimeType: "text/html", close: async () => undefined };
  }

  private async desktopStatus(signal: AbortSignal) {
    const status = await this.control.desktopStatus(this.options.desktopId, signal);
    if (status === "Stopped" || status === null) this.clearDesktopSession();
    return status;
  }

  /** The disk survives a power cycle. The old session says nothing about gateway readiness. */
  private clearDesktopSession() {
    this.tools.close?.();
    this.platform = undefined;
    this.platformKnown = false;
    this.scales.clear();
    this.pointers.clear();
  }

  /** Starts the desktop when it is off. True when this call started it. */
  private async ensureRunning(signal: AbortSignal) {
    const status = await this.control.desktopStatus(this.options.desktopId, signal);
    if (status === null) {
      throw sandboxNotFoundError("Wuying desktop not found");
    }
    if (status === "Running") return false;
    this.clearDesktopSession();
    if (status === "Stopping") await this.waitFor("Stopped", STOP_TIMEOUT_MS, signal);
    if (status !== "Starting" && status !== "Pending")
      await this.control.startDesktop(this.options.desktopId, signal);
    await this.waitFor("Running", START_TIMEOUT_MS, signal);
    return true;
  }

  private async waitFor(wanted: "Running" | "Stopped", timeoutMs: number, signal: AbortSignal) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if ((await this.control.desktopStatus(this.options.desktopId, signal)) === wanted) return;
      if (Date.now() >= deadline) throw new SandboxUnavailableError();
      await sleep(POLL_MS, undefined, { signal });
    }
  }

  /**
   * Until the desktop's gateway answers, or the time runs out on a gateway that stays down. A
   * desktop that just powered on is refused by the gateway until its MCP service is up, which
   * is waited for like a gateway that cannot be reached.
   */
  private async waitForGateway(timeoutMs: number, signal: AbortSignal) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        await this.desktop(signal);
        return;
      } catch (error) {
        // A refusal carries no kind of its own; a desktop tool's failure does.
        const notUp =
          error instanceof SandboxUnresponsiveError ||
          (error instanceof WuyingToolError && error.code === undefined);
        if (!notUp || Date.now() >= deadline) throw error;
        await abortableDelay(GATEWAY_POLL_MS, signal);
      }
    }
  }

  private async home(homeKey: string, signal: AbortSignal) {
    if (!HOME_KEY.test(homeKey)) throw new Error("computer home key is not portable");
    const desktop = await this.desktop(signal);
    return desktop.join(desktop.profile, "rakazo", homeKey);
  }

  /**
   * The desktop's OS and home folder, asked of its gateway once for every caller. The asking
   * runs to its own limit, so a caller with seconds to spare gives up alone instead of failing
   * a start that waits on the same answer.
   */
  private desktop(signal: AbortSignal) {
    if (!this.platform) {
      const pending = detectWuyingPlatform(this.tools, deadlineSignal(SHARED_WORK_TIMEOUT_MS));
      this.platform = pending;
      pending.then(
        () => {
          if (this.platform === pending) this.platformKnown = true;
        },
        () => {
          if (this.platform === pending) this.platform = undefined;
        },
      );
    }
    // Once known it is the answer at once, even to a caller that has stopped waiting.
    return this.platformKnown ? this.platform : withAbort(this.platform, signal);
  }

  /** A folder of its own for one detached command or key chord, removed when it ends. */
  private runDir(desktop: WuyingPlatform) {
    return desktop.join(desktop.profile, "rakazo", ".runs", randomUUID());
  }

  /** A workspace-relative path as an absolute path inside this computer's home. */
  private async target(computer: ComputerRef, relative: string, signal: AbortSignal) {
    const desktop = await this.desktop(signal);
    const normalized = normalizeDesktopWorkspacePath(relative, desktop.os);
    const home = await this.home(computer.botId, signal);
    return normalized ? desktop.join(home, ...normalized.split("/")) : home;
  }

  private async exists(target: string, signal: AbortSignal) {
    try {
      await this.tools.call("fs_info", { path: target }, signal);
      return true;
    } catch (error) {
      if (error instanceof WuyingToolError && error.code === "not_found") return false;
      throw error;
    }
  }

  /**
   * fs_mkdir makes one level. It says `conflict` of a folder that is already there and
   * `not_found` of one whose parent is missing, so the folder is made without looking first:
   * each look at the desktop is a gateway call of seconds.
   */
  private async mkdirs(target: string, signal: AbortSignal) {
    const desktop = await this.desktop(signal);
    const below = desktop.below(target);
    if (!below) throw new WorkspacePathError("Path escapes the computer workspace");
    if ((await this.mkdir(target, signal)) !== "parent missing") return;
    // Make each level from the profile down; one that is there, or just made by another call,
    // is passed over.
    let current = desktop.profile;
    for (const segment of below) {
      current = desktop.join(current, segment);
      await this.mkdir(current, signal);
    }
  }

  /** Makes one folder that may be there already, unless the one above it is missing. */
  private async mkdir(path: string, signal: AbortSignal): Promise<"made" | "parent missing"> {
    try {
      await this.tools.call("fs_mkdir", { path }, signal);
      return "made";
    } catch (error) {
      if (error instanceof WuyingToolError && error.code === "conflict") return "made";
      if (error instanceof WuyingToolError && error.code === "not_found") return "parent missing";
      throw error;
    }
  }

  private async list(
    directory: string,
    signal: AbortSignal,
    overflow = () => new Error(`computer folder has more than ${LIST_LIMIT} entries`),
  ) {
    const { separator } = await this.desktop(signal);
    const { data } = await this.tools.call(
      "fs_list",
      { path: directory, limit: LIST_LIMIT },
      signal,
    );
    const listing = data as {
      entries?: { kind?: string; path?: string; size?: number }[];
      truncated?: boolean;
    };
    if (listing.truncated) throw overflow();
    return (listing.entries ?? []).flatMap((entry) => {
      const name = entry.path?.split(separator).pop();
      if (!name || entry.kind === "symlink") return [];
      return [
        {
          name,
          kind: entry.kind === "directory" ? ("dir" as const) : ("file" as const),
          size: entry.kind === "directory" ? 0 : (entry.size ?? 0),
        },
      ];
    });
  }

  private native(computer: ComputerRef, x: number, y: number) {
    const scale = this.scales.get(computer.providerRef) ?? { x: 1, y: 1 };
    return { x: Math.round(x * scale.x), y: Math.round(y * scale.y) };
  }

  private async apply(computer: ComputerRef, action: ComputerAction, signal: AbortSignal) {
    if (action.kind === "wait") {
      await sleep(Math.min(Math.max(action.ms, 0), 5_000), undefined, { signal });
      return;
    }
    if (action.kind === "clipboard") {
      (await this.desktop(signal)).assertTypeable(action.text);
      await this.tools.call("input_text", { text: action.text }, signal);
      return;
    }
    if (action.kind === "key") {
      const press = (await this.desktop(signal)).keyPress(action.key, action.modifiers);
      if (press.chord !== undefined) await this.sendChord(press.chord, signal);
      else await this.tools.call("input_keyboard", { key: press.native, action: "press" }, signal);
      return;
    }
    if (action.kind === "pointer") {
      const at = this.native(computer, action.x, action.y);
      if (action.type === "down") {
        this.pointers.set(computer.providerRef, { ...at, button: action.button ?? "left" });
        await this.tools.call("input_mouse", { action: "move", ...at }, signal);
        return;
      }
      if (action.type === "up") {
        // The gateway has no separate button press and release; down then up is a drag or a click.
        const down = this.pointers.get(computer.providerRef);
        this.pointers.delete(computer.providerRef);
        const moved = down && (down.x !== at.x || down.y !== at.y);
        await this.tools.call(
          "input_mouse",
          moved
            ? { action: "drag", button: down.button, x: down.x, y: down.y, to_x: at.x, to_y: at.y }
            : { action: "click", button: down?.button ?? "left", ...at },
          signal,
        );
        return;
      }
      await this.tools.call(
        "input_mouse",
        action.type === "move"
          ? { action: "move", ...at }
          : { action: "click", button: action.button ?? "left", ...at },
        signal,
      );
      return;
    }
    if (action.kind === "scroll") {
      if (action.direction === "left" || action.direction === "right")
        throw new Error("Horizontal scrolling is not available on this computer");
      const amount = Math.max(1, Math.min(Math.round(action.amount ?? 3), 20));
      await this.tools.call(
        "input_mouse",
        {
          action: "scroll",
          scroll: action.direction === "up" ? amount : -amount,
          ...(action.x !== undefined && action.y !== undefined
            ? this.native(computer, action.x, action.y)
            : {}),
        },
        signal,
      );
      return;
    }
    if (action.kind === "open") {
      const target = await this.target(computer, action.path, signal);
      const { opener } = await this.desktop(signal);
      await this.tools.call("app_start", { program: opener, args: [target] }, signal);
      return;
    }
    if (action.kind === "launch") {
      await this.tools.call(
        "app_start",
        { program: action.application, args: action.uri ? [action.uri] : [] },
        signal,
      );
      return;
    }
    const { data } = await this.tools.call("window_list", {}, signal);
    const wanted = action.application.toLowerCase();
    const windows =
      (data as { windows?: { window_id?: string; title?: string; visible?: boolean }[] }).windows ??
      [];
    const match = windows.find(
      (window) => window.visible !== false && window.title?.toLowerCase().includes(wanted),
    );
    if (match?.window_id) {
      await this.tools.call(
        "window_update",
        { window_id: match.window_id, action: "activate" },
        signal,
      );
      return;
    }
    await this.tools.call(
      "app_start",
      { program: action.application, args: action.uri ? [action.uri] : [] },
      signal,
    );
  }
}
