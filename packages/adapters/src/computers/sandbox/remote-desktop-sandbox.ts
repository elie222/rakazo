import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  AdapterContext,
  CommandRequest,
  ComputerFileEntry,
  ComputerRef,
  PortableFile,
  ProcessEvent,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
  StreamedPortableFile,
  TerminalRequest,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { deadlineSignal, retry, withAbort } from "@rakazo/core";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { bestEffort, getLogger } from "@rakazo/logging";
import { installPageBrowserCommand, privatePageInput } from "../../browser/page-browser-install.js";
import { readWorkspaceArchive } from "../../storage/workspace-archive.js";
import {
  shouldSkipPortableWorkspaceFile,
  workspaceSaveFindCommand,
  workspaceTarOptions,
} from "../../storage/workspace-save-policy.js";
import { sandboxIdleMs } from "../computer-idle.js";
import { writePortableFilesInBatches } from "../computer-workspace.js";
import { PAGE_BROWSER_INTERRUPTED } from "../screens/computer-screens.js";
import {
  normalizeWorkspacePath,
  shellQuote,
  workspaceCwd,
  workspacePath,
  workspaceRelativePath,
} from "../screens/computer-support.js";
import {
  INSTALL_LINUX_BROWSER,
  LinuxDesktop,
  LinuxDesktopSandbox,
  onBotScreen,
  PREPARE_LINUX_DESKTOP,
} from "../screens/linux-desktop.js";
import { sandboxCommandArgv } from "./sandbox-command-environment.js";
import {
  isSandboxGoneError,
  isSandboxUnsafeStopError,
  sandboxNotFoundError,
} from "./sandbox-errors.js";
import {
  ARCHIVE_TOLERATED_ERRORS,
  FIND_ENTRY_FORMAT,
  onlyArchiveErrors,
  parseFindEntries,
  VANISHED_ENTRY_ERROR,
} from "./workspace-shell.js";

const DISPLAY_START = 20;
/** The page tools are optional, so a stalled download gives up as Boat's and Daytona's do. */
const PAGE_BROWSER_INSTALL_MS = 120_000;
const REMOTE_WORKSPACE = "/home/user/rakazo-home";
const REMOTE_BROWSER_PROFILES = `${REMOTE_WORKSPACE}/.browser-profiles`;
const REMOTE_ARCHIVE_PREFIX = "/tmp/rakazo-workspace-export-";
/** Each part is one read, held in memory until the archive reader has consumed it. */
const REMOTE_ARCHIVE_PART_BYTES = 32 * 1024 * 1024;
const REMOTE_ARCHIVE_TIMEOUT_MS = 30 * 60_000;

/** Common boundary used by the E2B, Novita and instabox desktop SDKs. */
export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface CommandStartOpts {
  cwd?: string;
  envs?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface EntryInfo {
  name: string;
  type?: string;
  size: number;
  mode: number;
}

export interface RemoteDesktop {
  readonly sandboxId: string;
  readonly trafficAccessToken?: string;
  readSize?(): Promise<ComputerSize | undefined>;
  setTimeout(timeoutMs: number): Promise<void>;
  getHost(port: number): string;
  /** For a provider that publishes no host: the proxy reaches each screen port through this. */
  tunnel?: { url(port: number): string; headers: Record<string, string> };
  commands: {
    run(
      command: string,
      options: CommandStartOpts & { background?: false },
    ): Promise<CommandResult>;
  };
  files: {
    makeDir(path: string): Promise<boolean>;
    list(path: string, options: { signal?: AbortSignal }): Promise<EntryInfo[]>;
    getInfo(path: string, options: { signal?: AbortSignal }): Promise<EntryInfo>;
    read(path: string, options: { format: "bytes"; signal?: AbortSignal }): Promise<Uint8Array>;
    write(
      files: Array<{ path: string; data: ArrayBuffer }>,
      options: { signal?: AbortSignal },
    ): Promise<unknown>;
  };
}

/** Lists a folder with `find` for a provider whose API has no file listing. */
export async function listRemoteEntries(
  run: (command: string) => Promise<CommandResult>,
  path: string,
): Promise<EntryInfo[]> {
  const result = await run(
    `find ${shellQuote(path)} -mindepth 1 -maxdepth 1 -printf '${FIND_ENTRY_FORMAT}'`,
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `cannot list ${path}`);
  return parseFindEntries(result.stdout).map((entry) => ({
    name: entry.path,
    type: entry.type === "f" ? "file" : entry.type === "d" ? "dir" : "other",
    size: entry.size,
    mode: entry.mode,
  }));
}

/** A file's size and mode from `stat`, for a provider whose API has no file info. */
export async function remoteEntryInfo(
  run: (command: string) => Promise<CommandResult>,
  path: string,
): Promise<EntryInfo> {
  const result = await run(`stat -L -c '%s %a' -- ${shellQuote(path)}`);
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `no such file: ${path}`);
  const [size, mode] = result.stdout.trim().split(" ");
  return {
    name: path.split("/").at(-1) ?? path,
    type: "file",
    size: Number(size),
    mode: Number.parseInt(mode ?? "0", 8),
  };
}

export interface RemoteDesktopSdk {
  /** `size` is the plan's size for a new computer; an SDK without sizes ignores it. */
  create(
    template: string,
    options: ReturnType<typeof remoteDesktopCreateOptions>,
    size?: ComputerSize,
  ): Promise<RemoteDesktop>;
  /**
   * Moves a stopped or paused computer to `size` before it starts; a running one keeps its size.
   * Throws `SandboxSizeUnavailableError` when the computer cannot start at that size.
   */
  resize?(id: string, size: ComputerSize, options: { apiKey: string }): Promise<void>;
  connect(id: string, options: { apiKey: string; timeoutMs: number }): Promise<RemoteDesktop>;
  connectRunning?(
    id: string,
    options: { apiKey: string; timeoutMs: number },
  ): Promise<RemoteDesktop>;
  keepAlive?(id: string, options: { apiKey: string; timeoutMs: number }): Promise<void>;
  /** Reads the sandbox's status without resuming it. */
  isStopped?(id: string, options: { apiKey: string; signal: AbortSignal }): Promise<boolean>;
  isRunning?(id: string, options: { apiKey: string; signal: AbortSignal }): Promise<boolean>;
  pause(id: string, options: { apiKey: string }): Promise<unknown>;
  kill(id: string, options: { apiKey: string }): Promise<boolean>;
}

export function remoteDesktopCreateOptions(botId: string, apiKey: string) {
  return {
    apiKey,
    timeoutMs: sandboxIdleMs(),
    metadata: { botId, rakazo: "computer" },
    resolution: [1280, 800] as [number, number],
    lifecycle: { onTimeout: "pause" as const, autoResume: false },
  };
}

// How the SDKs report a sandbox that is not running. Sandboxes pause on timeout, so this usually
// means paused rather than deleted; only a failed resume proves the sandbox is gone. Newer SDKs
// name the error instead, including one for a sandbox they could not reach to check.
const SANDBOX_NOT_RUNNING_NAMES = new Set([
  "SandboxNotFoundError",
  "SandboxNotRunningError",
  "SandboxUnreachableError",
]);
const SANDBOX_NOT_RUNNING =
  /likely due to sandbox timeout|killed or reached its end of life|probably not running anymore/i;

// The SDK's wording for a command that outlived its own timeoutMs (gRPC DeadlineExceeded).
const COMMAND_DEADLINE = /^deadline_exceeded|exceeding 'timeoutMs'/;

function isSandboxNotRunning(error: unknown): boolean {
  return (
    error instanceof Error &&
    (SANDBOX_NOT_RUNNING_NAMES.has(error.name) || SANDBOX_NOT_RUNNING.test(error.message))
  );
}

function statusCode(error: unknown): unknown {
  return error instanceof Error ? (error as { statusCode?: unknown }).statusCode : undefined;
}

function isTemplateMissingError(error: unknown): boolean {
  return error instanceof Error && (statusCode(error) === 404 || /^404:/.test(error.message));
}

export class RemoteDesktopSandboxProvider extends LinuxDesktopSandbox implements SandboxProvider {
  billsWhileRunning(): boolean {
    return true;
  }

  protected readonly desktops = new LinuxDesktop({
    environment: async () => ({
      homeDir: "/home/user",
      workspaceDir: REMOTE_WORKSPACE,
      browserProfilesDir: REMOTE_BROWSER_PROFILES,
      displayStart: DISPLAY_START,
      portStart: 6100,
      // The provider port proxy reaches the isolated sandbox through its network interface.
      bindHost: "0.0.0.0",
    }),
    run: async (computer, command, context) => {
      const result = await this.runSetupCommand(computer, command, context.signal);
      return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    },
    runWithInput: (computer, command, input, timeoutMs, context) =>
      this.runWithPrivateInput(computer, command, input, timeoutMs, context),
    screenUrl: async (computer, port) => {
      const box = await this.box(computer);
      // The host only names the screen inside the tunnel; without one it reaches nothing.
      return box.tunnel
        ? `http://screen.invalid:${port}/vnc.html`
        : `https://${box.getHost(port)}/vnc.html`;
    },
  });
  private readonly boxes = new Map<string, RemoteDesktop>();
  private readonly connections = new Map<string, Promise<RemoteDesktop>>();
  private readonly lastTouchedAt = new Map<string, number>();
  readonly pageBrowser?: SandboxProvider["pageBrowser"];

  constructor(
    private readonly config: {
      id: ComputerRef["kind"];
      /** Header carrying the sandbox's traffic token, where the provider's gateway requires one. */
      trafficAccessHeader?: string;
      label: string;
      apiKey: string;
      sdk: RemoteDesktopSdk;
      template: string;
      fallbackTemplate?: string;
      isTimeoutError: (error: unknown) => boolean;
      /** The provider's stock image has no browser, so setup installs one. */
      installsBrowser?: boolean;
      /** Installs and serves the page tools; set only where they were verified on its computers. */
      pageBrowser?: boolean;
    },
  ) {
    super();
    // Bots are offered page tools only where these computers install them.
    if (config.pageBrowser)
      this.pageBrowser = (computer, request, context) =>
        this.desktops.pageBrowser(computer, request, context);
  }

  describe() {
    return {
      id: this.config.id,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: true,
        pty: true,
        snapshots: true,
        takeover: true,
        persistentHome: true,
        multiScreen: true,
      },
    };
  }

  private async box(computer: ComputerRef, resume = false): Promise<RemoteDesktop> {
    const id = sandboxId(computer);
    const existing = this.boxes.get(id);
    if (existing) {
      const lastTouched = this.lastTouchedAt.get(id) ?? 0;
      // Fresh enough that the command keepalive's first extension lands before the timeout.
      if (!(resume && this.config.sdk.connectRunning) && Date.now() - lastTouched < extendEveryMs())
        return existing;
      try {
        await existing.setTimeout(sandboxIdleMs());
        this.lastTouchedAt.set(id, Date.now());
        return existing;
      } catch {
        // Paused, killed, mid-pause (409) or past the plan's lifetime: the handle is unusable
        // either way. Reconnecting resumes it, or proves it gone.
        this.drop(id, existing);
      }
    }
    return this.connect(id, resume);
  }

  private connect(id: string, resume = false): Promise<RemoteDesktop> {
    const cached = this.boxes.get(id);
    if (cached) return Promise.resolve(cached);
    const pending = this.connections.get(id);
    if (pending) return pending;
    let connection!: Promise<RemoteDesktop>;
    const connect = resume
      ? this.config.sdk.connect
      : (this.config.sdk.connectRunning ?? this.config.sdk.connect);
    connection = connect(id, { apiKey: this.config.apiKey, timeoutMs: sandboxIdleMs() })
      .catch((error: unknown) => {
        throw isBeingKilled(error) ? sandboxGoneError(this.config.label, id, error) : error;
      })
      .then((connected) => {
        if (this.connections.get(id) !== connection) {
          throw new Error("computer connection stopped during teardown");
        }
        this.boxes.set(connected.sandboxId, connected);
        this.lastTouchedAt.set(connected.sandboxId, Date.now());
        return connected;
      })
      .finally(() => {
        if (this.connections.get(id) === connection) this.connections.delete(id);
      });
    this.connections.set(id, connection);
    return connection;
  }

  /**
   * The provider answers for a paused sandbox the way it does for a deleted one. Resume it so callers
   * keep the sandbox; the resume itself throws if the sandbox is really gone.
   */
  private async recover(
    computer: ComputerRef,
    desktop: RemoteDesktop,
    error: unknown,
  ): Promise<unknown> {
    if (!isSandboxNotRunning(error)) return error;
    const id = sandboxId(computer);
    // stop() or destroy() forgot this handle on purpose; resuming it would undo them.
    if (this.boxes.get(id) !== desktop && !this.boxes.has(id) && !this.connections.has(id)) {
      return new Error("computer stopped during the request");
    }
    this.drop(id, desktop);
    await this.connect(id);
    return new Error("computer was not running and has been resumed; try again");
  }

  private async use<T>(
    computer: ComputerRef,
    work: (desktop: RemoteDesktop) => Promise<T>,
  ): Promise<T> {
    const desktop = await this.box(computer);
    try {
      return await work(desktop);
    } catch (error) {
      throw await this.recover(computer, desktop, error);
    }
  }

  async provision(
    request: {
      botId: string;
      homePath: string;
      providerRef?: string;
      providerKind?: ComputerRef["kind"];
      size?: ComputerSize;
    },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    if (request.providerRef && request.providerKind === this.config.id) {
      try {
        const cached = this.boxes.get(request.providerRef);
        const started = await this.isAsleep(request.providerRef, context.signal);
        if (started && cached) this.drop(request.providerRef, cached);
        if (request.size && this.config.sdk.resize) {
          await this.config.sdk.resize(request.providerRef, request.size, {
            apiKey: this.config.apiKey,
          });
        }
        const desktop = await this.box(
          {
            id: request.providerRef,
            providerRef: request.providerRef,
            kind: this.config.id,
            botId: request.botId,
          },
          true,
        );
        const size = await bestEffort("read running computer size", desktop.readSize?.());
        return {
          id: desktop.sandboxId,
          botId: request.botId,
          kind: this.config.id,
          providerRef: desktop.sandboxId,
          fresh: false,
          ...(started && { started: true }),
          ...(size && { size }),
        };
      } catch (error) {
        this.boxes.delete(request.providerRef);
        // A transport failure says nothing about the workspace still on the server.
        if (!isSandboxGoneError(error)) throw error;
      }
    }
    const desktop = await this.createDesktop(
      remoteDesktopCreateOptions(request.botId, this.config.apiKey),
      request.size,
    );
    this.boxes.set(desktop.sandboxId, desktop);
    this.lastTouchedAt.set(desktop.sandboxId, Date.now());
    const size = await bestEffort("read new computer size", desktop.readSize?.());
    return {
      id: desktop.sandboxId,
      botId: request.botId,
      kind: this.config.id,
      providerRef: desktop.sandboxId,
      fresh: true,
      ...(size && { size }),
    };
  }

  private async isAsleep(id: string, abort: AbortSignal): Promise<boolean> {
    const { isRunning } = this.config.sdk;
    if (!isRunning) return false;
    const signal = deadlineSignal(15_000, abort);
    const running = await bestEffort(
      "read computer status before connecting",
      withAbort(isRunning(id, { apiKey: this.config.apiKey, signal }), signal),
    );
    return running === false;
  }

  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    return this.checkState(computer, context, "isRunning");
  }

  async isStopped(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    return this.checkState(computer, context, "isStopped");
  }

  private async checkState(
    computer: ComputerRef,
    context: AdapterContext,
    check: "isRunning" | "isStopped",
  ) {
    const sdk = this.config.sdk;
    if (computer.kind !== this.config.id || !sdk[check]) return false;
    try {
      const signal =
        check === "isStopped" ? deadlineSignal(15_000, context.signal) : context.signal;
      return await withAbort(
        sdk[check](sandboxId(computer), {
          apiKey: this.config.apiKey,
          signal,
        }),
        signal,
      );
    } catch (error) {
      if (check === "isRunning" && isSandboxGoneError(error)) return false;
      throw error;
    }
  }

  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    if (computer.fresh)
      await this.use(computer, (desktop) => desktop.files.makeDir(REMOTE_WORKSPACE));
    const setup = this.config.installsBrowser
      ? [PREPARE_LINUX_DESKTOP, INSTALL_LINUX_BROWSER].join("\n")
      : PREPARE_LINUX_DESKTOP;
    const result = await this.runSetupCommand(computer, setup, context.signal);
    if (result.exitCode !== 0)
      throw new Error(result.stderr || "could not prepare computer desktop tools");
    if (this.config.pageBrowser) await this.installPageBrowser(computer, context);
  }

  /** Without the page tools, bots keep the desktop tools, which still work. */
  private async installPageBrowser(computer: ComputerRef, context: AdapterContext): Promise<void> {
    // The installer carries the helper's files, more than one command may hold, so it runs from a file.
    const script = `/tmp/rakazo-page-browser-${randomUUID()}.sh`;
    let installed = false;
    let unsafeStop = false;
    let stage = "transfer";
    let exitCode: number | undefined;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), PAGE_BROWSER_INSTALL_MS);
    const signal = AbortSignal.any([context.signal, deadline.signal]);
    try {
      await this.use(computer, (desktop) =>
        desktop.files.write(
          [{ path: script, data: toArrayBuffer(Buffer.from(installPageBrowserCommand())) }],
          { signal },
        ),
      );
      stage = "install";
      signal.throwIfAborted();
      const result = await this.runSetupCommand(
        computer,
        `status=0; bash ${shellQuote(script)} || status=$?; rm -f -- ${shellQuote(script)}; exit "$status"`,
        signal,
        PAGE_BROWSER_INSTALL_MS,
      );
      exitCode = result.exitCode;
      installed = exitCode === 0;
    } catch (error) {
      unsafeStop = isSandboxUnsafeStopError(error);
      if (unsafeStop) throw error;
      context.signal.throwIfAborted();
      if (isSandboxGoneError(error)) throw error;
    } finally {
      clearTimeout(timer);
      if (!unsafeStop)
        await this.runSetupCommand(
          computer,
          `rm -f -- ${shellQuote(script)}`,
          undefined,
          10_000,
        ).catch((error: unknown) => {
          if (isSandboxGoneError(error) || isSandboxUnsafeStopError(error)) throw error;
        });
    }
    context.signal.throwIfAborted();
    if (!installed)
      getLogger().warn("sandbox.page_browser", {
        provider: this.config.id,
        outcome: "install_failed",
        stage,
        exitCode,
        timedOut: deadline.signal.aborted,
      });
  }

  /** Hands a page request to a command on its stdin, through a private file. */
  private async runWithPrivateInput(
    computer: ComputerRef,
    command: string,
    input: string,
    timeoutMs: number,
    context: AdapterContext,
  ): Promise<{ code: number; stdout: string }> {
    context.signal.throwIfAborted();
    let unsafeStop = false;
    const page = privatePageInput();
    const created = await this.run(computer, page.create, { timeoutMs: 10_000 });
    if (created.exitCode !== 0) throw new Error("Could not prepare browser input");
    try {
      context.signal.throwIfAborted();
      try {
        await this.use(computer, (desktop) =>
          desktop.files.write([{ path: page.file, data: toArrayBuffer(Buffer.from(input)) }], {
            signal: context.signal,
          }),
        );
      } catch (error) {
        unsafeStop = isSandboxUnsafeStopError(error);
        if (isSandboxGoneError(error) || unsafeStop) throw error;
        throw new Error("Could not transfer browser input");
      }
      context.signal.throwIfAborted();
      // Not cancelled midway: an action already sent finishes, then the abort is reported.
      let result: CommandResult;
      try {
        result = await this.run(computer, page.run(command), { timeoutMs });
      } catch (error) {
        unsafeStop = isSandboxUnsafeStopError(error);
        if (isSandboxGoneError(error) || unsafeStop) throw error;
        context.signal.throwIfAborted();
        // The bot gets the page tools' own failure, never the provider's error text.
        throw new Error(PAGE_BROWSER_INTERRUPTED);
      }
      context.signal.throwIfAborted();
      return { code: result.exitCode, stdout: result.stdout };
    } finally {
      let cleaned = false;
      if (!unsafeStop) {
        await retry(
          async () => {
            const result = await this.run(computer, page.cleanup, { timeoutMs: 10_000 });
            if (result.exitCode !== 0) throw new Error("Browser input cleanup failed");
          },
          {
            attempts: 2,
            delayMs: 0,
            retryable: (error) => !isSandboxGoneError(error) && !isSandboxUnsafeStopError(error),
          },
        ).then(
          () => {
            cleaned = true;
          },
          (error: unknown) => {
            if (isSandboxGoneError(error) || isSandboxUnsafeStopError(error)) throw error;
          },
        );
      }
      if (!cleaned)
        getLogger().warn("sandbox.page_browser", {
          provider: this.config.id,
          outcome: "input_cleanup_failed",
        });
    }
  }

  async *execute(
    computer: ComputerRef,
    requested: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const request = onBotScreen(requested, context, DISPLAY_START);
    const result = await this.run(computer, sandboxCommandArgv(request).map(shellQuote).join(" "), {
      cwd: request.outsideWorkspace
        ? "/tmp"
        : workspaceCwd(REMOTE_WORKSPACE, request.cwd, ["/home/user"]),
      envs: request.env,
      signal: context.signal,
      timeoutMs: boundedSandboxCommandTimeoutMs(request.timeoutMs),
    });
    if (result.stdout) yield { type: "stdout", data: result.stdout };
    if (result.stderr) yield { type: "stderr", data: result.stderr };
    yield { type: "exit", code: result.exitCode };
  }

  override async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    return this.withTrafficAccess(
      computer,
      await this.desktops.connectScreen(computer, request, context),
    );
  }
  override async connectTerminal(
    computer: ComputerRef,
    request: TerminalRequest,
    context: AdapterContext,
  ) {
    return this.withTrafficAccess(
      computer,
      await this.desktops.connectTerminal(computer, request, context),
    );
  }
  /** A missing token stays off the request. */
  private withTrafficAccess<T extends { url: string | null }>(
    computer: ComputerRef,
    session: T,
  ): T & { headers?: Record<string, string>; tunnel?: string } {
    const tunnel = this.boxes.get(sandboxId(computer))?.tunnel;
    if (tunnel && session.url) {
      const port = Number(new URL(session.url).port);
      return { ...session, tunnel: tunnel.url(port), headers: tunnel.headers };
    }
    const header = this.config.trafficAccessHeader;
    if (!header) return session;
    const token = this.boxes.get(sandboxId(computer))?.trafficAccessToken;
    if (!token) return session;
    return { ...session, headers: { [header]: token } };
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const relative = workspaceRelativePath(REMOTE_WORKSPACE, directory);
    const entries = await this.use(computer, (desktop) =>
      desktop.files.list(workspacePath(REMOTE_WORKSPACE, relative), { signal: context.signal }),
    );
    return entries.flatMap((entry) => {
      if (entry.type !== "file" && entry.type !== "dir") return [];
      return [
        {
          path: normalizeWorkspacePath(relative ? `${relative}/${entry.name}` : entry.name),
          kind: entry.type,
          size: entry.size,
          ...(entry.type === "file" && entry.mode & 0o100 ? { executable: true } : {}),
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
    const target = workspacePath(REMOTE_WORKSPACE, filePath);
    return this.use(computer, async (desktop) => {
      if (options?.maxBytes !== undefined) {
        const info = await desktop.files.getInfo(target, { signal: context.signal });
        if (info.size > options.maxBytes) {
          throw new SandboxFileTooLargeError(options.maxBytes);
        }
      }
      const content = await desktop.files.read(target, { format: "bytes", signal: context.signal });
      // The file can grow between the size check and the read.
      if (options?.maxBytes !== undefined && content.byteLength > options.maxBytes) {
        throw new SandboxFileTooLargeError(options.maxBytes);
      }
      return content;
    });
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    await this.use(computer, (desktop) => writeRemoteFiles(desktop, [file], context));
  }

  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ): AsyncIterable<PortableFile | StreamedPortableFile> {
    const desktop = await this.box(computer);
    await this.desktops.stopBrowsers(computer, context);
    try {
      yield* keepingAwake(desktop, this.readWorkspaceArchive(computer, desktop, context, limits));
    } catch (error) {
      throw await this.recover(computer, desktop, error);
    }
  }

  /**
   * One archive, read in a few large parts: a request per file pays the provider's round trip
   * thousands of times for the browser profiles, which held a Team computer for minutes.
   */
  private async *readWorkspaceArchive(
    computer: ComputerRef,
    desktop: RemoteDesktop,
    context: AdapterContext,
    limits: WorkspaceExportLimits | undefined,
  ): AsyncIterable<PortableFile | StreamedPortableFile> {
    const archive = `${REMOTE_ARCHIVE_PREFIX}${randomUUID()}`;
    try {
      const result = await this.run(
        computer,
        `bash -c ${shellQuote(archiveRemoteWorkspaceCommand(archive))}`,
        { signal: context.signal, timeoutMs: REMOTE_ARCHIVE_TIMEOUT_MS },
      );
      if (result.exitCode !== 0) {
        throw new Error(
          `could not archive ${this.config.label} workspace (exit ${result.exitCode})`,
        );
      }
      const parts = Number(result.stdout.trim());
      async function* chunks() {
        for (let part = 0; part < parts; part++) {
          yield await desktop.files.read(remoteArchivePart(archive, part), {
            format: "bytes",
            signal: context.signal,
          });
        }
      }
      for await (const file of readWorkspaceArchive(chunks(), limits)) {
        if (!shouldSkipPortableWorkspaceFile(file.path)) yield file;
      }
    } finally {
      await bestEffort(
        "remove remote workspace archive",
        desktop.commands.run(`rm -f -- ${archive}.*`, { timeoutMs: 10_000 }),
      );
    }
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<void> {
    await this.desktops.stopBrowsers(computer, context);
    await writePortableFilesInBatches(files, 32, (batch) =>
      this.use(computer, (desktop) => writeRemoteFiles(desktop, batch, context)),
    );
    // Imported browser profiles remain dormant until their owning bot needs a desktop.
  }

  async keepAlive(computer: ComputerRef): Promise<void> {
    if (this.config.sdk.keepAlive) {
      await this.config.sdk.keepAlive(sandboxId(computer), {
        apiKey: this.config.apiKey,
        timeoutMs: sandboxIdleMs(),
      });
      return;
    }
    // Force box()'s probe: extend the timeout, or reconnect, which resumes the sandbox and
    // throws when it is gone or the key no longer works.
    this.lastTouchedAt.delete(sandboxId(computer));
    await this.box(computer);
  }

  async stop(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    const id = sandboxId(computer);
    this.forget(id);
    // A failed pause leaves the sandbox running and billing, so the caller must know.
    await this.config.sdk.pause(id, { apiKey: this.config.apiKey });
  }

  async destroy(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    const id = sandboxId(computer);
    this.forget(id);
    // Killing by id never resumes a paused sandbox; false means it was already gone.
    await this.config.sdk.kill(id, { apiKey: this.config.apiKey });
  }

  /** Prefer the right-sized template; an account that has not built it keeps the stock one. */
  private async createDesktop(
    options: ReturnType<typeof remoteDesktopCreateOptions>,
    size: ComputerSize | undefined,
  ): Promise<RemoteDesktop> {
    const create = (template: string) =>
      size
        ? this.config.sdk.create(template, options, size)
        : this.config.sdk.create(template, options);
    try {
      return await create(this.config.template);
    } catch (error) {
      if (!this.config.fallbackTemplate || !isTemplateMissingError(error)) throw error;
      getLogger().warn(
        `${this.config.label} computer template is not built; using the stock desktop template`,
        {
          template: this.config.template,
        },
      );
      return create(this.config.fallbackTemplate);
    }
  }

  private forget(id: string): void {
    this.boxes.delete(id);
    this.connections.delete(id);
    this.lastTouchedAt.delete(id);
  }

  /** Drop a failed handle unless a reconnect has already replaced it. */
  private drop(id: string, desktop: RemoteDesktop): void {
    if (this.boxes.get(id) !== desktop) return;
    this.boxes.delete(id);
    this.lastTouchedAt.delete(id);
  }

  private runSetupCommand(
    computer: ComputerRef,
    command: string,
    signal?: AbortSignal,
    timeoutMs = boundedSandboxCommandTimeoutMs(undefined),
  ): Promise<CommandResult> {
    // The SDK's outer login shell can fail its logout hook under `set -e`, even after `exit 0`.
    return this.run(computer, `bash -c ${shellQuote(command)}`, {
      ...(signal ? { signal } : {}),
      timeoutMs,
    });
  }

  /**
   * Run with an explicit timeout (the SDK default is 60s), holding the sandbox awake throughout.
   * A non-zero exit or the command's own deadline is a result, not an error.
   */
  private run(
    computer: ComputerRef,
    command: string,
    options: CommandStartOpts & { background?: false; timeoutMs: number },
  ): Promise<CommandResult> {
    return this.use(computer, async (desktop) => {
      try {
        return await whileAwake(desktop, desktop.commands.run(command, options));
      } catch (error) {
        if (
          this.config.isTimeoutError(error) &&
          error instanceof Error &&
          COMMAND_DEADLINE.test(error.message)
        ) {
          const message = `command timed out after ${options.timeoutMs} ms\n`;
          return { exitCode: 124, stdout: "", stderr: message, error: message };
        }
        const result = (error as { result?: CommandResult }).result;
        if (result) return result;
        throw error;
      }
    });
  }
}

async function writeRemoteFiles(
  desktop: RemoteDesktop,
  files: readonly PortableFile[],
  context: AdapterContext,
) {
  if (!files.length) return;
  await desktop.files.write(
    files.map((file) => ({
      path: workspacePath(REMOTE_WORKSPACE, file.path),
      data: toArrayBuffer(file.content),
    })),
    { signal: context.signal },
  );
  const executable = files
    .filter((file) => file.executable)
    .map((file) => shellQuote(workspacePath(REMOTE_WORKSPACE, file.path)));
  if (executable.length) {
    await desktop.commands.run(`chmod 700 -- ${executable.join(" ")}`, {
      signal: context.signal,
    });
  }
}

/**
 * Reading a large workspace can outlast the idle window, and the provider pauses the sandbox mid-read
 * when it does. Extend the timeout until the reader finishes.
 */
export async function* keepingAwake<T>(
  desktop: Pick<RemoteDesktop, "setTimeout">,
  items: AsyncIterable<T>,
): AsyncIterable<T> {
  await desktop.setTimeout(sandboxIdleMs()).catch(() => undefined);
  const stop = extendPeriodically(desktop);
  try {
    yield* items;
  } finally {
    stop();
  }
}

/** The provider timeout is an absolute deadline that command activity does not move. */
async function whileAwake<T>(
  desktop: Pick<RemoteDesktop, "setTimeout">,
  work: Promise<T>,
): Promise<T> {
  const stop = extendPeriodically(desktop);
  try {
    return await work;
  } finally {
    stop();
  }
}

function extendPeriodically(desktop: Pick<RemoteDesktop, "setTimeout">): () => void {
  const idleMs = sandboxIdleMs();
  // A failed extension surfaces through the work itself once the provider pauses the sandbox.
  const timer = setInterval(
    () => void desktop.setTimeout(idleMs).catch(() => undefined),
    extendEveryMs(),
  );
  return () => clearInterval(timer);
}

/** A third of the idle window, so a handle box() returns outlives the first extension. */
function extendEveryMs(): number {
  return Math.min(60_000, sandboxIdleMs() / 3);
}

/**
 * Writes the files a save keeps as a gzipped pax tar split into numbered parts beside `archive`,
 * and prints how many parts there are. tar stores hard links as files and never selects a
 * symbolic link. A file or folder that vanished mid-walk or mid-archive is left out; any other
 * error fails it.
 */
export function archiveRemoteWorkspaceCommand(
  archive: string,
  workspace = REMOTE_WORKSPACE,
): string {
  const tolerated = onlyArchiveErrors("errors", ARCHIVE_TOLERATED_ERRORS);
  return [
    `archive=${archive}`,
    // Archives an interrupted export left behind.
    `find /tmp -maxdepth 1 -name '${path.posix.basename(REMOTE_ARCHIVE_PREFIX)}*' -mmin +60 -delete 2>/dev/null`,
    `cd ${shellQuote(workspace)} || exit 2`,
    // An entry that vanishes mid-walk, as a bot's own command can remove one, is left out.
    `${workspaceSaveFindCommand()} -print0 > "$archive.list" 2> "$archive.find-errors" || { [ $? -eq 1 ] && ${onlyArchiveErrors("find-errors", [VANISHED_ENTRY_ERROR])}; } || exit 2`,
    "set -o pipefail",
    // tar's own status tells a vanished file (1, or 2 with only tolerated errors) from a failure.
    `{ tar --create ${workspaceTarOptions.join(" ")} --null --no-recursion --files-from="$archive.list" --file=- 2> "$archive.errors"; echo $? > "$archive.status"; } | gzip -1 | split -b ${REMOTE_ARCHIVE_PART_BYTES} -d -a 4 - "$archive.part." || exit 1`,
    'tar_status=$(cat "$archive.status")',
    `if [ "$tar_status" -eq 2 ] && ${tolerated}; then tar_status=0; fi`,
    'case "$tar_status" in 0|1) ;; *) exit 1 ;; esac',
    'ls -1 "$archive".part.* | wc -l',
  ].join("\n");
}

function remoteArchivePart(archive: string, part: number): string {
  return `${archive}.part.${String(part).padStart(4, "0")}`;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function sandboxId(computer: ComputerRef): string {
  return computer.providerRef || computer.id;
}

function isBeingKilled(error: unknown): boolean {
  return error instanceof Error && statusCode(error) === 409 && /kill/i.test(error.message);
}

/** Named so isSandboxGoneError lets callers replace the sandbox. */
function sandboxGoneError(label: string, id: string, cause: unknown): Error {
  return sandboxNotFoundError(`${label} sandbox ${id} is being deleted`, { cause });
}
