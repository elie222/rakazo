import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  BoatApi,
  Sandbox as BoatMachine,
  Command200Response,
  CommandResponse,
  FileUrlResponse,
  SandboxStateEnum,
  SandboxTypeEnum,
  SavedSnapshot,
} from "@boatdev/sdk";
import type {
  AdapterContext,
  CommandRequest,
  ComputerFileEntry,
  ComputerRef,
  DevSandboxCommandRequest,
  DevSandboxConnection,
  DevSandboxCreateRequest,
  DevSandboxRef,
  DevSandboxTemplateTarget,
  PageBrowserCommand,
  PageBrowserResult,
  PortableFile,
  ProcessEvent,
  SandboxDestroyOptions,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
  StreamedPortableFile,
  TerminalRequest,
  UnreferencedMachine,
  UnreferencedMachineRecords,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import {
  SandboxCwdMissingError,
  SandboxDamagedError,
  SandboxDiskTooLargeError,
  SandboxFileTooLargeError,
  SandboxRateLimitError,
  SandboxSizeUnavailableError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
  WorkspaceSaveFailedError,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { deadlineSignal, parseRetryAfter, retry } from "@rakazo/core";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { getLogger } from "@rakazo/logging";
import {
  installAgentBrowserCommand,
  installPageBrowserCommand,
} from "../../../browser/page-browser-install.js";
import {
  BASE_SNAPSHOT_BUILD_TIMEOUT_MS,
  BaseSnapshotCache,
  computerSnapshotName,
} from "../../../computers/computer-base-snapshot.js";
import { writePortableFilesInBatches } from "../../../computers/computer-workspace.js";
import {
  deleteUnreferencedMachine,
  recordUnreferencedMachine,
} from "../../../computers/sandbox/sandbox-cleanup.js";
import { sandboxCommandArgv } from "../../../computers/sandbox/sandbox-command-environment.js";
import {
  abortedCommandEvents,
  timedOutCommandEvents,
} from "../../../computers/sandbox/sandbox-command-events.js";
import {
  isSandboxGoneError,
  isSandboxNotFoundError,
  SandboxConnectionRequiredError,
} from "../../../computers/sandbox/sandbox-errors.js";
import {
  shellExportScript,
  sourceEnvironmentCommand,
} from "../../../computers/sandbox/sandbox-shell-environment.js";
import {
  ARCHIVE_TOLERATED_ERRORS,
  FIND_ENTRY_FORMAT,
  grepLineEndings,
  parseFindEntries,
  VANISHED_ENTRY_ERROR,
} from "../../../computers/sandbox/workspace-shell.js";
import {
  normalizeWorkspacePath,
  shellQuote,
  workspaceCwd,
  workspacePath,
  workspaceRelativePath,
} from "../../../computers/screens/computer-support.js";
import {
  LinuxDesktop,
  LinuxDesktopSandbox,
  onBotScreen,
  PREPARE_LINUX_DESKTOP,
  VERIFY_LINUX_DESKTOP,
} from "../../../computers/screens/linux-desktop.js";
import { TLS_CERTIFICATE_CODES } from "../../../mcp/remote-mcp.js";
import { readWorkspaceArchive } from "../../../storage/workspace-archive.js";
import {
  shouldSkipPortableWorkspaceFile,
  workspaceSaveFindCommand,
} from "../../../storage/workspace-save-policy.js";
import type { BoatKey, BoatSandboxSdk } from "./boat-client.js";
import {
  BOAT_GONE_CHECK_TIMEOUT_MS,
  boatSandboxGone,
  createBoatClient,
  nextPoll,
} from "./boat-client.js";
import {
  boatComputer,
  boatComputerSize,
  boatDevSandboxMachineType,
  boatDevSandboxSize,
  boatMachineType,
} from "./boat-computer.js";
import {
  BoatApiError,
  boatCwdMissing,
  boatResumeInProgress,
  boatRetryAfterMs,
  boatRetryableRefusal,
  boatSdk,
} from "./boat-errors.js";
import { listBoatStoppedFiles, readBoatStoppedFile } from "./boat-stopped-file.js";

const DISPLAY_START = 20;
const BOAT_HOME = "/home/user";
const BOAT_WORKSPACE = `${BOAT_HOME}/rakazo-home`;
const BOAT_BROWSER_PROFILES = `${BOAT_WORKSPACE}/.browser-profiles`;
/** Outside the workspace so checkpoints never carry it. Boat runs every command as `user`. */
const BOAT_COMMAND_ENV = "/home/user/.rakazo-command-env";
/** Where an export archives the workspace; outside it for the same reason. */
const BOAT_ARCHIVE_PREFIX = "/tmp/rakazo-workspace-archive-";
const BOAT_READY_TIMEOUT_MS = 5 * 60_000;
const BOAT_RECOVER_POLL_MAX_MS = 15_000;
const BOAT_RESTORE_RETRY_MS = 1_000;
/** The output of a finished detached command keeps at most this much of each stream's end. */
const BOAT_COMMAND_TAIL_BYTES = 1_000_000;
const BOAT_API_COMMAND_TIMEOUT_SECONDS = 600;
const BOAT_TTL_SECONDS = 2 * 60 * 60;
/** Archiving runs detached: Node's fetch drops a response with no headers after 300 seconds. */
const BOAT_ARCHIVE_TIMEOUT_MS = 9 * 60_000;
/** A whole workspace downloads as one archive, so it gets longer than a single file. */
const BOAT_ARCHIVE_TRANSFER_TIMEOUT_MS = 30 * 60_000;
const BOAT_INLINE_FILE_MAX_BYTES = 5 * 1024 * 1024;
const BOAT_ARTIFACT_MAX_BYTES = 50 * 1024 * 1024;
const BOAT_TRANSFER_TIMEOUT_MS = 5 * 60_000;
const BOAT_DOWNLOAD_ATTEMPTS = 3;
const BOAT_DOWNLOAD_RETRY_DELAYS_MS = [250, 750] as const;
const BOAT_DOWNLOAD_MAX_RETRY_AFTER_MS = 10_000;
/** Boat archives an abandoned build sandbox soon after a crashed build. */
const BOAT_SNAPSHOT_BUILD_TTL_SECONDS = 30 * 60;

const RUNNABLE_STATES = new Set<SandboxStateEnum>(["ready", "idle", "running"]);
const BOAT_NOT_RUNNING_CODES = new Set([
  "sandbox_not_ready",
  "machine_not_running",
  "sandbox_resuming",
]);
const BOAT_RECOVER_WAIT_CODES = new Set([
  "sandbox_is_reachable",
  "too_soon",
  "recover_unsupported",
  "reset_failed",
]);

/** A sandbox a call works on, with what that call wakes it at if it finds it stopped. */
type BoatTarget = Pick<ComputerRef, "startSize" | "trial"> & {
  id: string;
  devType?: SandboxTypeEnum;
  devTtlSeconds?: number;
};

interface BoatCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

export class BoatSandboxProvider extends LinuxDesktopSandbox implements SandboxProvider {
  billsWhileRunning(): boolean {
    return true;
  }

  private readonly client: BoatSandboxSdk;
  protected readonly desktops = new LinuxDesktop({
    browserVmMemory: boatComputer.capabilities.browserVmMemory,
    environment: async () => ({
      homeDir: "/home/user",
      workspaceDir: BOAT_WORKSPACE,
      browserProfilesDir: BOAT_BROWSER_PROFILES,
      displayStart: DISPLAY_START,
      portStart: 6100,
      // The provider port proxy reaches the isolated sandbox through its network interface.
      bindHost: "0.0.0.0",
    }),
    run: async (computer, command, context) => {
      const result = await this.runCommand(
        this.target(computer),
        `bash -c ${shellQuote(command)}`,
        undefined,
        120_000,
        context.signal,
      );
      return {
        code: result.timedOut ? 124 : result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
    screenUrl: async (computer, port, context) => {
      const sandbox = this.target(computer);
      const hosted = await this.whenRunnable(sandbox, context.signal, () =>
        this.client.hostPort(
          { sandboxId: sandbox.id, hostPortRequest: { port, _public: false } },
          { signal: context.signal },
        ),
      );
      if (!hosted.url) throw new Error("Boat did not return a desktop URL");
      const url = new URL(hosted.url);
      if (
        url.protocol !== "https:" ||
        !url.hostname.endsWith(".on.boat.dev") ||
        !url.searchParams.get("_token")
      )
        throw new Error("Boat desktop URL is not protected");
      url.pathname = "/vnc.html";
      return url.toString();
    },
    runWithInput: async (computer, command, input, timeoutMs, context) => {
      const sandbox = this.target(computer);
      const { id } = sandbox;
      const inputFile = `${BOAT_COMMAND_ENV}/${randomUUID()}`;
      let removed = false;
      try {
        await this.writePrivateFile(sandbox, inputFile, input, context.signal);
        const result = await this.runCommand(
          sandbox,
          `exec 0< ${shellQuote(inputFile)} || exit 1; rm -f -- ${shellQuote(inputFile)}; ${command}`,
          undefined,
          timeoutMs,
          context.signal,
        );
        removed = !result.timedOut;
        return { code: result.timedOut ? 124 : result.exitCode, stdout: result.stdout };
      } finally {
        if (!removed) {
          await this.rawCommand(id, `rm -f -- ${shellQuote(inputFile)}`, 10).catch(() => undefined);
        }
      }
    },
  });
  private readonly pendingProvisions = new Map<string, Promise<ComputerRef>>();
  private readonly prepared = new Set<string>();
  private readonly preparations = new Map<string, Promise<void>>();
  private readonly baseSnapshot = new BaseSnapshotCache({
    provider: "boat",
    name: BOAT_COMPUTER_SNAPSHOT,
    build: () => this.buildComputerSnapshot(),
    warnMissingOnce: true,
  });

  private readonly machines: UnreferencedMachineRecords | undefined;

  constructor(
    config: {
      apiKey: BoatKey;
      apiUrl?: string;
      publicUrlsOnly?: boolean;
      unreferencedMachines?: UnreferencedMachineRecords;
    },
    api?: BoatSandboxSdk,
  ) {
    super();
    this.machines = config.unreferencedMachines;
    this.client = createBoatClient(config, api);
  }

  describe() {
    return {
      id: "boat",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: true,
        pty: false,
        snapshots: true,
        takeover: true,
        persistentHome: true,
        multiScreen: true,
      },
    };
  }

  async provision(
    request: {
      botId: string;
      homePath: string;
      providerRef?: string;
      providerKind?: ComputerRef["kind"];
      savedAt?: Date;
      size?: ComputerSize;
      trial?: boolean;
    },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    const reconnecting = request.providerRef && request.providerKind === "boat";
    const key = reconnecting ? request.providerRef! : `new:${request.botId}`;
    const pending = this.pendingProvisions.get(key);
    if (pending) return pending;
    let provision!: Promise<ComputerRef>;
    provision = this.provisionOnce(request, context).finally(() => {
      if (this.pendingProvisions.get(key) === provision) this.pendingProvisions.delete(key);
    });
    this.pendingProvisions.set(key, provision);
    return provision;
  }

  private async provisionOnce(
    request: {
      botId: string;
      providerRef?: string;
      providerKind?: ComputerRef["kind"];
      savedAt?: Date;
      size?: ComputerSize;
      trial?: boolean;
    },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    const type = boatMachineType(request.size, request.trial);
    if (request.providerRef && request.providerKind === "boat") {
      try {
        const running = await this.ensureRunnable(request.providerRef, context.signal, {
          savedAt: request.savedAt,
          type,
        });
        return { ...this.ref(request.providerRef, request.botId, false), ...running };
      } catch (error) {
        if (!isSandboxGoneError(error)) throw error;
        this.forget(request.providerRef);
      }
    }

    const create = (from?: string) =>
      this.client.create(
        {
          createSandboxRequest: {
            ttlSeconds: BOAT_TTL_SECONDS,
            noEnv: true,
            env: {
              RAKAZO_BOT_ID: request.botId,
              RAKAZO_SANDBOX: "computer",
            },
            ...(from ? { from } : {}),
            ...(type ? { type } : {}),
          },
        },
        { signal: context.signal },
      );
    const from = await this.computerSnapshot(context.signal);
    let created: Awaited<ReturnType<typeof create>>;
    try {
      created = await create(from);
    } catch (error) {
      if (!from || !(error instanceof BoatApiError) || error.code !== "snapshot_not_found") {
        throw boatSizeError(error);
      }
      // Removed from the account since this process saw it; rebuild it and install as before.
      this.baseSnapshot.lost();
      created = await create().catch((failure: unknown) => {
        throw boatSizeError(failure);
      });
    }
    return {
      ...this.ref(created.sandbox.id, request.botId, true),
      size: boatComputerSize(created.sandbox.type),
    };
  }

  /**
   * Builds the saved snapshot new computers start from, unless it is already ready: a fresh
   * sandbox with no account environment and no bot data, with the desktop tools installed
   * and checked. The build sandbox is deleted afterwards.
   */
  async buildComputerSnapshot(
    signal: AbortSignal = AbortSignal.timeout(BASE_SNAPSHOT_BUILD_TIMEOUT_MS),
  ): Promise<{ name: string; built: boolean }> {
    const name = BOAT_COMPUTER_SNAPSHOT;
    // A save already in progress, from another process or an earlier run, may finish it.
    if ((await this.settledSnapshot(name, signal))?.status === "ready") {
      return { name, built: false };
    }
    const { sandbox } = await this.client.create(
      { createSandboxRequest: { ttlSeconds: BOAT_SNAPSHOT_BUILD_TTL_SECONDS, noEnv: true } },
      { signal },
    );
    const machine = { provider: "boat", machineId: sandbox.id };
    await recordUnreferencedMachine(this.machines, machine, BASE_SNAPSHOT_BUILD_TIMEOUT_MS);
    try {
      await this.ensureRunnable(sandbox.id, signal);
      for (const command of BOAT_COMPUTER_SETUP) {
        const result = await this.runCommand(sandbox, command, undefined, 15 * 60_000, signal);
        if (result.exitCode !== 0 || result.timedOut) {
          throw new Error("could not prepare the Boat computer snapshot", {
            cause: new Error(commandFailure(result)),
          });
        }
      }
      await this.client.saveSavedSnapshot(
        { savedSnapshotSaveRequest: { sandboxId: sandbox.id, name } },
        { signal },
      );
      const snapshot = await this.settledSnapshot(name, signal);
      if (snapshot?.status !== "ready") {
        throw new Error(`Boat could not save snapshot ${name}`, {
          cause: snapshot?.error ? new Error(snapshot.error) : undefined,
        });
      }
      return { name, built: true };
    } finally {
      await deleteUnreferencedMachine(this.machines, machine, (signal) =>
        this.deleteMachine(machine, signal),
      );
    }
  }

  /** The saved snapshot once any save in progress has finished, or undefined when absent. */
  private async settledSnapshot(
    name: string,
    signal: AbortSignal,
  ): Promise<SavedSnapshot | undefined> {
    for (let pause = 2_000; ; pause = nextPoll(pause)) {
      const snapshot = await this.savedSnapshot(name, signal);
      if (snapshot?.status !== "saving") return snapshot;
      await delay(pause, undefined, { signal });
    }
  }

  /** The snapshot a new computer starts from, once it is ready. */
  private computerSnapshot(signal: AbortSignal): Promise<string | undefined> {
    return this.baseSnapshot.current(signal, async () => {
      const snapshot = await this.savedSnapshot(BOAT_COMPUTER_SNAPSHOT, signal);
      return snapshot?.status === "ready"
        ? "ready"
        : snapshot?.status === "saving"
          ? "saving"
          : "absent";
    });
  }

  private async savedSnapshot(
    name: string,
    signal: AbortSignal,
  ): Promise<SavedSnapshot | undefined> {
    try {
      return (await this.client.getSavedSnapshot({ name }, { signal })).snapshot;
    } catch (error) {
      if (error instanceof BoatApiError && error.response.status === 404) return undefined;
      throw error;
    }
  }

  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const sandbox = this.target(computer);
    const { id } = sandbox;
    if (this.prepared.has(id)) return;
    const pending = this.preparations.get(id);
    if (pending) return pending;
    let preparation!: Promise<void>;
    preparation = (async () => {
      await this.wake(sandbox, context.signal);
      const result = await this.runCommand(
        sandbox,
        configureBoatWorkspaceCommand(),
        undefined,
        60_000,
        context.signal,
      );
      // Creating two directories outlasting a minute means the machine stopped answering.
      if (result.timedOut)
        throw new SandboxUnresponsiveError("could not prepare Boat workspace (timed out)");
      if (result.exitCode !== 0) {
        throw new Error(`could not prepare Boat workspace (${commandFailure(result)})`);
      }
      const runtime = await this.runCommand(
        sandbox,
        PREPARE_LINUX_DESKTOP,
        undefined,
        180_000,
        context.signal,
      );
      if (runtime.timedOut)
        throw new SandboxUnresponsiveError("could not prepare computer desktop tools (timed out)");
      if (runtime.exitCode !== 0)
        throw new Error("could not prepare computer desktop tools", {
          cause: new Error(commandFailure(runtime)),
        });
      const pageBrowser = await this.runCommand(
        sandbox,
        installPageBrowserCommand(),
        undefined,
        120_000,
        context.signal,
      );
      // Without it the page tools fall back to the desktop tools, which still work.
      if (pageBrowser.exitCode !== 0 || pageBrowser.timedOut)
        getLogger().warn("sandbox.page_browser", {
          provider: "boat",
          outcome: "install_failed",
          error: commandFailure(pageBrowser),
        });
      if (this.preparations.get(id) !== preparation) {
        throw new Error("Boat workspace preparation was invalidated during teardown");
      }
      this.prepared.add(id);
    })().finally(() => {
      if (this.preparations.get(id) === preparation) this.preparations.delete(id);
    });
    this.preparations.set(id, preparation);
    return preparation;
  }

  async *execute(
    computer: ComputerRef,
    requested: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const request = onBotScreen(requested, context, DISPLAY_START);
    if (context.signal.aborted) {
      yield* abortedCommandEvents();
      return;
    }
    const sandbox = this.target(computer);
    const { id } = sandbox;
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    const argv = sandboxCommandArgv({
      ...request,
      argv: request.argv.length ? request.argv : ["true"],
    })
      .map(shellQuote)
      .join(" ");
    // Boat's command API has no env field, and command text shows in `ps` and Boat's logs.
    const environment = shellExportScript(request.env ?? {});
    const envFile = environment ? `${BOAT_COMMAND_ENV}/${randomUUID()}` : undefined;
    let envFileRemoved = !envFile;
    try {
      if (envFile) await this.writePrivateFile(sandbox, envFile, environment, context.signal);
      const result = await this.runCommand(
        sandbox,
        envFile ? sourceEnvironmentCommand(envFile, argv) : argv,
        request.outsideWorkspace
          ? undefined
          : path.posix.relative(BOAT_HOME, workspaceCwd(BOAT_WORKSPACE, request.cwd, [BOAT_HOME])),
        timeoutMs,
        context.signal,
      );
      envFileRemoved = !envFile || !result.timedOut;
      if (context.signal.aborted) {
        yield* abortedCommandEvents();
        return;
      }
      if (result.timedOut) {
        yield* timedOutCommandEvents(timeoutMs, result);
        return;
      }
      if (result.stdout) yield { type: "stdout", data: result.stdout };
      if (result.stderr) yield { type: "stderr", data: result.stderr };
      yield { type: "exit", code: result.exitCode };
    } catch (error) {
      if (context.signal.aborted || isAbortError(error)) {
        yield* abortedCommandEvents();
        return;
      }
      if (boatCwdMissing(error)) throw new SandboxCwdMissingError(BOAT_WORKSPACE, { cause: error });
      throw error;
    } finally {
      // The command removes the file as it starts; this covers a command that never did.
      if (!envFileRemoved) {
        await this.rawCommand(id, `rm -f -- ${shellQuote(envFile!)}`, 10).catch(() => undefined);
      }
    }
  }

  override async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    return this.authenticatedScreen(await this.desktops.connectScreen(computer, request, context));
  }
  override async connectTerminal(
    computer: ComputerRef,
    request: TerminalRequest,
    context: AdapterContext,
  ) {
    return this.authenticatedScreen(
      await this.desktops.connectTerminal(computer, request, context),
    );
  }
  /** Boat's query token bootstraps a browser cookie through a redirect. Keep it server-side. */
  private authenticatedScreen<T extends { url: string | null }>(
    session: T,
  ): T & { headers?: Record<string, string> } {
    if (!session.url) return session;
    const url = new URL(session.url);
    const token = url.searchParams.get("_token");
    if (!token || !/^[a-zA-Z0-9_-]+$/.test(token))
      throw new Error("Boat desktop URL is not protected");
    url.searchParams.delete("_token");
    const socket = new URL(url.searchParams.get("path")!, url);
    socket.searchParams.delete("_token");
    url.searchParams.set("path", `${socket.pathname}${socket.search}`);
    return { ...session, url: url.toString(), headers: { cookie: `_port_auth=${token}` } };
  }
  async pageBrowser(
    computer: ComputerRef,
    request: PageBrowserCommand,
    context: AdapterContext,
  ): Promise<PageBrowserResult> {
    return this.desktops.pageBrowser(computer, request, context);
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    // Name children from the folder find walks, so each listed path reads back the same file.
    const target = workspacePath(BOAT_WORKSPACE, workspaceRelativePath(BOAT_WORKSPACE, directory));
    const relative = workspaceRelativePath(BOAT_WORKSPACE, target);
    const result = await this.runCommand(
      this.target(computer),
      listBoatFilesCommand(target),
      undefined,
      60_000,
      context.signal,
    );
    // The file browser can ask for a folder deleted since it last listed.
    if (result.exitCode === BOAT_LISTING_MISSING && !result.timedOut) return [];
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error(`could not list Boat workspace (${commandStatus(result)})`);
    }
    return parseBoatFileEntries(Buffer.from(result.stdout, "base64"), relative);
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array> {
    return this.readRemoteFile(
      this.target(computer),
      workspacePath(BOAT_WORKSPACE, filePath),
      context.signal,
      options?.maxBytes,
    );
  }

  readStoppedFile(
    ...[computer, filePath, context, options]: Parameters<
      NonNullable<SandboxProvider["readStoppedFile"]>
    >
  ) {
    return readBoatStoppedFile(
      this.client,
      this.id(computer),
      workspacePath(BOAT_WORKSPACE, filePath),
      context.signal,
      options,
    );
  }

  listStoppedFiles(
    ...[computer, directory, context, options]: Parameters<
      NonNullable<SandboxProvider["listStoppedFiles"]>
    >
  ) {
    const relative = workspaceRelativePath(
      BOAT_WORKSPACE,
      workspacePath(BOAT_WORKSPACE, workspaceRelativePath(BOAT_WORKSPACE, directory)),
    );
    return listBoatStoppedFiles(this.client, this.id(computer), relative, context.signal, options);
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    await this.writeFiles(this.target(computer), [file], context);
  }

  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ): AsyncIterable<PortableFile | StreamedPortableFile> {
    const sandbox = this.target(computer);
    const { id } = sandbox;
    await this.desktops.stopBrowsers(computer, context).catch((error: unknown) => {
      const reason = diskFailure(error instanceof Error ? error.message : String(error));
      throw reason ? new WorkspaceSaveFailedError(reason, { cause: error }) : error;
    });
    // One archive, not a request per file: Boat rate limits every API call by IP, and a
    // workspace can hold thousands of files.
    const archive = `${BOAT_ARCHIVE_PREFIX}${randomUUID()}.tar.gz`;
    try {
      const result = await this.runCommand(
        sandbox,
        archiveBoatWorkspaceCommand(archive, { limits }),
        undefined,
        BOAT_ARCHIVE_TIMEOUT_MS,
        context.signal,
        true,
      );
      if (!result.timedOut && result.exitCode === BOAT_ARCHIVE_TOO_MANY_FILES) {
        throw new WorkspaceTooLargeError("files");
      }
      if (!result.timedOut && result.exitCode === BOAT_ARCHIVE_TOO_MANY_BYTES) {
        throw new WorkspaceTooLargeError("bytes");
      }
      if (result.exitCode !== 0 || result.timedOut) {
        const failure = new Error(`could not archive Boat workspace (${commandStatus(result)})`);
        const reason = result.timedOut
          ? "timed_out"
          : result.exitCode === BOAT_LISTING_UNREADABLE
            ? "unreadable"
            : diskFailure(result.stderr);
        throw reason ? new WorkspaceSaveFailedError(reason, { cause: failure }) : failure;
      }
      const response = await this.signedDownload(
        sandbox,
        archive,
        context.signal,
        BOAT_ARCHIVE_TRANSFER_TIMEOUT_MS,
      );
      if (!response.body) throw new Error("Boat returned an empty workspace archive");
      for await (const file of readWorkspaceArchive(response.body, limits)) {
        if (!shouldSkipPortableWorkspaceFile(file.path)) yield file;
      }
    } finally {
      await this.rawCommand(id, `rm -f -- ${shellQuote(archive)}`, 10).catch(() => undefined);
    }
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<void> {
    const sandbox = this.target(computer);
    await this.desktops.stopBrowsers(computer, context);
    // A restore can land on a computer that kept its disk, which can hold read-only files such as
    // git packs, and Boat's file API cannot replace a read-only file.
    const writable = await this.runCommand(
      sandbox,
      BOAT_WRITABLE_WORKSPACE_COMMAND,
      undefined,
      60_000,
      context.signal,
    );
    if (writable.timedOut)
      throw new Error("could not prepare Boat workspace for restore (timed out)");
    await writePortableFilesInBatches(
      files,
      8,
      (batch) => this.writeFiles(sandbox, batch, context),
      context.signal,
    );
    // Browser profiles are imported without opening a shared browser.
  }

  async keepAlive(computer: ComputerRef): Promise<void> {
    await this.client.update({
      sandboxId: this.id(computer),
      updateSandboxRequest: { ttlSeconds: BOAT_TTL_SECONDS },
    });
  }

  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (computer.kind !== "boat") return false;
    try {
      // Its caller retries an unread status itself, so a rate limit's wait is cut short here.
      const { sandbox } = await this.client.get(
        { sandboxId: this.id(computer) },
        {
          signal: AbortSignal.any([
            context.signal,
            AbortSignal.timeout(BOAT_GONE_CHECK_TIMEOUT_MS),
          ]),
        },
      );
      return RUNNABLE_STATES.has(sandbox.state);
    } catch (error) {
      if (isSandboxGoneError(error)) return false;
      throw error;
    }
  }

  async isStopped(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    try {
      const { sandbox } = await this.client.get(
        { sandboxId: this.id(computer) },
        { signal: context.signal },
      );
      return sandbox.state === "archived" && !sandbox.dataExpiredAt;
    } catch (error) {
      if (isSandboxGoneError(error)) return false;
      throw error;
    }
  }

  /**
   * Boat saves the disk before it archives, and refuses the stop while that save keeps failing,
   * leaving the sandbox running. With `discardUnsaved` such a stop is forced, which keeps Boat's
   * last good snapshot.
   */
  async stop(
    computer: ComputerRef,
    context: AdapterContext,
    options?: { discardUnsaved?: boolean },
  ): Promise<void> {
    const id = this.id(computer);
    try {
      const { sandbox } = await this.client.get({ sandboxId: id }, { signal: context.signal });
      // A cancelled sandbox never got a machine, so there is nothing to stop.
      if (sandbox.state === "cancelled") return;
      if (sandbox.state !== "archived" && sandbox.state !== "archiving") {
        await this.client.stop({ sandboxId: id }, { signal: context.signal });
      }
      let forced = false;
      await this.waitForState(id, new Set(["archived"]), context, async (current) => {
        if (forced || !options?.discardUnsaved || current.stop?.status !== "failing") return;
        logRecovery("force_stop", "stop_refused");
        await this.client.stop(
          { sandboxId: id, stopRequest: { force: true } },
          { signal: context.signal },
        );
        forced = true;
      });
    } catch (error) {
      if (!isSandboxGoneError(error)) throw error;
    } finally {
      this.forget(id);
    }
  }

  async assertDestroyConnection(computer: ComputerRef, signal: AbortSignal): Promise<void> {
    const result = await this.client
      .get({ sandboxId: this.id(computer) }, { signal })
      .catch((error: unknown) => {
        // An expired workspace may still have a provider record. Strict deletion checks again.
        if (isSandboxNotFoundError(error)) return null;
        if (error instanceof BoatApiError && [401, 403].includes(error.response.status))
          throw new SandboxConnectionRequiredError();
        throw error;
      });
    const access = result?.sandbox?.access;
    if (access === "use" || access === "view") throw new SandboxConnectionRequiredError();
  }

  async destroy(
    computer: ComputerRef,
    context: AdapterContext,
    options?: SandboxDestroyOptions,
  ): Promise<void> {
    const id = this.id(computer);
    try {
      await this.client.deleteSandbox(
        id,
        options?.requireRemoval ? { signal: context.signal } : undefined,
      );
    } catch (error) {
      if (!(error instanceof BoatApiError && error.code === "api_key_action_forbidden"))
        throw error;
      if (options?.requireRemoval) throw new SandboxConnectionRequiredError();
      // Reset can replace the computer and leave the sandbox to the key that created it.
      getLogger().warn("sandbox.destroy", { provider: "boat", outcome: "not_owned" });
    } finally {
      this.forget(id);
    }
  }

  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await this.client.deleteSandbox(machine.machineId, { signal });
  }

  async resolveDevSandboxConnection(): Promise<DevSandboxConnection | null> {
    return { kind: "boat", ownConnection: false, connectionUserId: null };
  }

  async createDevSandbox(
    request: DevSandboxCreateRequest,
    context: AdapterContext,
  ): Promise<Omit<DevSandboxRef, "id">> {
    const type = boatDevSandboxMachineType(request.size);
    const created = await this.client
      .create(
        {
          createSandboxRequest: {
            ttlSeconds: request.ttlSeconds,
            noEnv: true,
            env: {
              RAKAZO_BOT_ID: request.botId,
              RAKAZO_SANDBOX: "dev",
            },
            type,
            ...(request.templateRef ? { from: request.templateRef } : {}),
          },
        },
        { signal: context.signal },
      )
      .catch((error: unknown) => {
        throw boatSizeError(error);
      });
    const machine = { provider: "boat", machineId: created.sandbox.id };
    await recordUnreferencedMachine(this.machines, machine, 10 * 60_000);
    return {
      kind: "boat",
      providerRef: created.sandbox.id,
      size: boatDevSandboxSize(created.sandbox.type),
      ownConnection: false,
      connectionUserId: request.connectionUserId,
    };
  }

  async *execDevSandbox(
    sandbox: DevSandboxRef,
    request: DevSandboxCommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    if (context.signal.aborted) {
      yield* abortedCommandEvents();
      return;
    }
    const target: BoatTarget = {
      id: sandbox.providerRef,
      devType: boatDevSandboxMachineType(sandbox.size),
      devTtlSeconds: request.ttlSeconds,
    };
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    const argv = ["bash", "-c", request.command].map(shellQuote).join(" ");
    const result = await this.runCommand(target, argv, request.cwd, timeoutMs, context.signal);
    if (context.signal.aborted) {
      yield* abortedCommandEvents();
      return;
    }
    if (result.timedOut) {
      yield* timedOutCommandEvents(timeoutMs, result);
      return;
    }
    if (result.stdout) yield { type: "stdout", data: result.stdout };
    if (result.stderr) yield { type: "stderr", data: result.stderr };
    yield { type: "exit", code: result.exitCode };
  }

  async deleteDevSandbox(sandbox: DevSandboxRef, signal: AbortSignal): Promise<void> {
    try {
      await this.client.deleteSandbox(sandbox.providerRef, { signal });
    } finally {
      this.forget(sandbox.providerRef);
    }
  }

  async saveDevTemplate(
    sandbox: DevSandboxRef,
    templateRef: string,
    context: AdapterContext,
  ): Promise<void> {
    const signal = deadlineSignal(5 * 60_000, context.signal);
    await this.ensureRunnable(
      sandbox.providerRef,
      signal,
      undefined,
      boatDevSandboxMachineType(sandbox.size),
    );
    await this.client.saveSavedSnapshot(
      { savedSnapshotSaveRequest: { sandboxId: sandbox.providerRef, name: templateRef } },
      { signal },
    );
    const snapshot = await this.settledSnapshot(templateRef, signal);
    if (snapshot?.status !== "ready") {
      throw new Error(`Boat could not save template snapshot ${templateRef}`, {
        cause: snapshot?.error ? new Error(snapshot.error) : undefined,
      });
    }
  }

  async deleteDevTemplate(template: DevSandboxTemplateTarget, signal: AbortSignal): Promise<void> {
    try {
      await this.client.deleteSavedSnapshot({ name: template.templateRef }, { signal });
    } catch (error) {
      if (error instanceof BoatApiError && error.response.status === 404) return;
      throw error;
    }
  }

  /**
   * Waits until the sandbox can run commands, resuming or recovering it on the way. Throws a
   * gone error when Boat cannot bring it back, so the caller replaces it from its checkpoint.
   * Returns the confirmed size and whether this call started it.
   *
   * A sandbox in `error` follows Boat's documented order: recover it and wait for it to answer;
   * if it still does not, force-stop it to its last good snapshot and resume that. It is gone
   * instead when it has no snapshot, or when the caller's saved workspace is at least as new,
   * since a replacement restores that save in full. The rollback happens only on `reconnect`,
   * before anything runs on the sandbox; elsewhere it is reported unavailable until then. On
   * `reconnect`, a stopped sandbox whose snapshot is older than the saved workspace is gone too.
   *
   * A stopped or lost machine resumes at the reconnect's type, or else at `startType`. Outside a
   * reconnect a type Boat refuses is dropped and it resumes at the one it has.
   */
  private async ensureRunnable(
    id: string,
    signal?: AbortSignal,
    reconnect?: { savedAt?: Date; type?: SandboxTypeEnum },
    startType?: SandboxTypeEnum,
    ttlSeconds?: number,
  ): Promise<{ started: boolean; size?: ComputerSize }> {
    const logWait = sandboxWaitLog(id, "start");
    const gone = (sandbox: BoatMachine, reason: string) => {
      logRecovery("gone", reason);
      const error = boatSandboxGone(id);
      logWait(sandbox, "failed", error);
      return error;
    };
    let deadline = Date.now() + BOAT_READY_TIMEOUT_MS;
    let started = false;
    let recovering = false;
    let forced = false;
    let pause = 500;
    while (true) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("Boat preparation aborted");
      }
      const { sandbox } = await this.client.get({ sandboxId: id }, { signal });
      if (RUNNABLE_STATES.has(sandbox.state)) {
        logWait(sandbox, "completed");
        if (recovering) logRecovery(forced ? "resumed" : "answered");
        return { started, size: boatComputerSize(sandbox.type) };
      }
      // `cancelled` is terminal, and a stopped sandbox whose data Boat deleted cannot resume.
      if (sandbox.state === "cancelled" || sandbox.dataExpiredAt)
        throw gone(sandbox, sandbox.dataExpiredAt ? "data_expired" : "cancelled");
      const snapshotAt = sandbox.snapshotCompletedAt;
      if (sandbox.state === "archived" && !started) {
        // A stop forced past a failing save, or one whose last save failed, keeps an older
        // snapshot than the workspace the caller saved since; that save wins.
        if (reconnect?.savedAt && snapshotAt && reconnect.savedAt > snapshotAt) {
          throw gone(sandbox, "checkpoint_newer");
        }
      }
      if (Date.now() < deadline) logWait(sandbox);
      if (sandbox.state === "archived" && !started) {
        await this.resumeAt(id, signal, reconnect, startType, ttlSeconds);
        started = true;
      } else if (sandbox.state === "error" && !recovering) {
        logRecovery("wait", await this.recover(id, signal, reconnect, startType, ttlSeconds));
        recovering = started = true;
      }
      if (Date.now() >= deadline) {
        if (sandbox.state !== "error") {
          const error = new SandboxUnavailableError({
            cause: new Error(`Boat ${id} did not become ready`),
          });
          logWait(sandbox, "failed", error);
          throw error;
        }
        if (forced || !snapshotAt) {
          throw gone(sandbox, forced ? "resume_failed" : "no_snapshot");
        }
        if (!reconnect) {
          logRecovery("deferred");
          const error = new SandboxUnavailableError({
            cause: new Error(`Boat ${id} is not answering`),
          });
          logWait(sandbox, "failed", error);
          throw error;
        }
        if (reconnect.savedAt && reconnect.savedAt >= snapshotAt) {
          throw gone(sandbox, "checkpoint_newer");
        }
        // Read just now and still not answering, so the stop cannot cut off live work.
        logRecovery("force_stop");
        logWait(sandbox, "force_stop");
        await this.client.stop({ sandboxId: id, stopRequest: { force: true } }, { signal });
        forced = true;
        started = false;
        deadline = Date.now() + BOAT_READY_TIMEOUT_MS;
      }
      // A recovering machine usually answers within 1-2 minutes; back off further while it reboots.
      pause = nextPoll(pause, sandbox.state === "error" ? BOAT_RECOVER_POLL_MAX_MS : undefined);
      await delay(pause, undefined, { signal });
    }
  }

  /**
   * Boat archives a sandbox by itself when its TTL runs out, and then refuses work with
   * `sandbox_not_ready` without running it; a machine that stopped underneath it answers
   * `machine_not_running`, and one still waking answers `sandbox_resuming`. Wake or recover
   * it and try once more. A sandbox that just started can refuse work it never ran while it
   * restores its disk; that work is sent again until it becomes ready.
   */
  private async whenRunnable<Result>(
    sandbox: BoatTarget,
    signal: AbortSignal | undefined,
    call: () => Promise<Result>,
  ): Promise<Result> {
    const deadline = Date.now() + BOAT_READY_TIMEOUT_MS;
    const send = () => {
      let tried = false;
      let lastRefusal: unknown;
      return retry(
        () => {
          if (tried && Date.now() >= deadline) throw lastRefusal;
          tried = true;
          return call();
        },
        {
          attempts: Number.POSITIVE_INFINITY,
          delayMs: (_attempt, error) => restoreRetryDelayMs(error),
          delay: waitWithSignal,
          signal,
          retryable: (error) => {
            if (notRunning(error) || !boatRetryableRefusal(error)) return false;
            lastRefusal = error;
            return Date.now() + restoreRetryDelayMs(error) < deadline;
          },
        },
      );
    };
    try {
      return await send();
    } catch (error) {
      if (!notRunning(error)) {
        if (error instanceof BoatApiError && error.retryable) {
          throw new SandboxUnavailableError({ cause: error });
        }
        throw error;
      }
      await this.wake(sandbox, signal);
      try {
        return await send();
      } catch (retryError) {
        // Boat reported the machine up, then refused again; a later attempt finds it settled.
        if (
          notRunning(retryError) ||
          (retryError instanceof BoatApiError && retryError.retryable)
        ) {
          throw new SandboxUnavailableError({ cause: retryError });
        }
        throw retryError;
      }
    }
  }

  /** Brings the sandbox up for a call, at the call's size if it has to start it. */
  private async wake(sandbox: BoatTarget, signal: AbortSignal | undefined): Promise<void> {
    const type = sandbox.devType ?? boatMachineType(sandbox.startSize, sandbox.trial);
    await this.ensureRunnable(sandbox.id, signal, undefined, type, sandbox.devTtlSeconds);
  }

  /** A reconnect handles a refused type itself, so it can report that it started at another. */
  private async resumeAt(
    id: string,
    signal: AbortSignal | undefined,
    reconnect: { type?: SandboxTypeEnum } | undefined,
    startType: SandboxTypeEnum | undefined,
    ttlSeconds?: number,
  ): Promise<void> {
    if (reconnect) return this.resume(id, signal, reconnect.type, ttlSeconds);
    try {
      await this.resume(id, signal, startType, ttlSeconds);
    } catch (error) {
      if (!startType || !(error instanceof SandboxSizeUnavailableError)) throw error;
      getLogger().warn("sandbox.size_unavailable", {
        provider: "boat",
        size: boatComputerSize(startType),
        reason: error.reason,
      });
      await this.resume(id, signal, undefined, ttlSeconds);
    }
  }

  private async resume(
    id: string,
    signal?: AbortSignal,
    type?: SandboxTypeEnum,
    ttlSeconds = BOAT_TTL_SECONDS,
  ): Promise<void> {
    try {
      await this.client.resume(
        {
          sandboxId: id,
          resumeRequest: { noEnv: true, ttlSeconds, ...(type ? { type } : {}) },
        },
        { signal },
      );
    } catch (error) {
      // Another job's resume is already bringing it up; the caller waits for that one.
      if (!boatResumeInProgress(error)) throw boatSizeError(error);
    }
  }

  /**
   * Boat's documented way out of the `error` state: power-cycle the machine, or resume. Returns
   * Boat's reason when it refused and the caller can only wait for the sandbox to answer.
   */
  private async recover(
    id: string,
    signal: AbortSignal | undefined,
    reconnect: { type?: SandboxTypeEnum } | undefined,
    startType: SandboxTypeEnum | undefined,
    ttlSeconds?: number,
  ): Promise<string | undefined> {
    try {
      await this.client.recover({ sandboxId: id }, { signal });
    } catch (error) {
      if (!(error instanceof BoatApiError) || error.response.status !== 409) throw error;
      if (error.code === "no_machine") {
        await this.resumeAt(id, signal, reconnect, startType, ttlSeconds);
        return error.code;
      }
      // Already answering again, or an earlier recover is still running. A machine Boat cannot
      // power-cycle, or whose power-cycle failed, can still answer again by itself.
      if (error.code && BOAT_RECOVER_WAIT_CODES.has(error.code)) return error.code;
      throw error;
    }
  }

  private async waitForState(
    id: string,
    states: Set<BoatMachine["state"]>,
    context: AdapterContext,
    onWait?: (sandbox: BoatMachine) => Promise<void>,
  ): Promise<BoatMachine> {
    const logWait = sandboxWaitLog(id, "stop");
    const deadline = Date.now() + BOAT_READY_TIMEOUT_MS;
    for (let pause = 1_000; ; pause = nextPoll(pause)) {
      if (context.signal.aborted) throw context.signal.reason ?? new Error("Boat wait aborted");
      const response = await this.client.get({ sandboxId: id }, { signal: context.signal });
      if (states.has(response.sandbox.state)) {
        logWait(response.sandbox, "completed");
        return response.sandbox;
      }
      if (response.sandbox.state === "error") {
        const error = new Error(`Boat ${id} entered the error state`);
        logWait(response.sandbox, "failed", error);
        throw error;
      }
      if (Date.now() < deadline) logWait(response.sandbox);
      await onWait?.(response.sandbox);
      // A transition Boat has not finished in time is a delay on its side; the caller retries.
      if (Date.now() >= deadline) {
        const error = new SandboxUnresponsiveError(
          `Boat ${id} did not reach ${[...states].join("/")}`,
        );
        logWait(response.sandbox, "failed", error);
        throw error;
      }
      await delay(pause, undefined, { signal: context.signal });
    }
  }

  /** Writes a file only `user` can read, into the command environment directory. */
  private async writePrivateFile(
    sandbox: BoatTarget,
    file: string,
    content: string,
    signal: AbortSignal,
  ): Promise<void> {
    // Preparation makes the private directory; repeat it for commands that skipped preparation.
    if (!this.prepared.has(sandbox.id)) {
      const result = await this.runCommand(
        sandbox,
        commandEnvDirectoryCommand(),
        undefined,
        60_000,
        signal,
      );
      if (result.exitCode !== 0) {
        throw new Error(`could not prepare Boat command environment (${commandFailure(result)})`);
      }
    }
    await this.whenRunnable(sandbox, signal, () =>
      this.client.writeFile(
        {
          sandboxId: sandbox.id,
          fileWriteRequest: {
            path: file,
            content: Buffer.from(content).toString("base64"),
            encoding: "base64",
          },
        },
        { signal },
      ),
    );
  }

  private async writeFiles(
    sandbox: BoatTarget,
    files: readonly PortableFile[],
    context: AdapterContext,
  ): Promise<void> {
    if (!files.length) return;
    await Promise.all(
      files.map((file) =>
        file.content.byteLength > BOAT_INLINE_FILE_MAX_BYTES
          ? this.uploadFile(sandbox, file, context)
          : this.whenRunnable(sandbox, context.signal, () =>
              this.client.writeFile(
                {
                  sandboxId: sandbox.id,
                  fileWriteRequest: {
                    path: workspacePath(BOAT_WORKSPACE, file.path),
                    content: Buffer.from(file.content).toString("base64"),
                    encoding: "base64",
                  },
                },
                { signal: context.signal },
              ),
            ),
      ),
    );
    const executable = files.map(
      (file) =>
        `${file.executable ? "700" : "600"} ${shellQuote(workspacePath(BOAT_WORKSPACE, file.path))}`,
    );
    const result = await this.runCommand(
      sandbox,
      executable.map((entry) => `chmod ${entry}`).join(" && "),
      undefined,
      60_000,
      context.signal,
    );
    if (result.exitCode !== 0) {
      throw new Error(`could not set Boat file permissions (${commandFailure(result)})`);
    }
  }

  private async uploadFile(
    sandbox: BoatTarget,
    file: PortableFile,
    context: AdapterContext,
  ): Promise<void> {
    context.signal.throwIfAborted();
    const filePath = workspacePath(BOAT_WORKSPACE, file.path);
    const signed = await this.whenRunnable(sandbox, context.signal, () =>
      this.client.createUploadUrl(
        { sandboxId: sandbox.id, fileUrlRequest: { path: filePath } },
        { signal: context.signal },
      ),
    );
    const url = signedFileUrl(signed, "upload", filePath);
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(BOAT_TRANSFER_TIMEOUT_MS)]);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "PUT",
        // A view, not a copy: a large file is held in memory once.
        body: file.content as Uint8Array<ArrayBuffer>,
        headers: { "Content-Type": "application/octet-stream" },
        credentials: "omit",
        redirect: "error",
        signal,
      });
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new SandboxUnresponsiveError("Boat file upload failed");
    }
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw transferError("upload", response.status, retryAfterMs);
  }

  private async readRemoteFile(
    sandbox: BoatTarget,
    filePath: string,
    signal?: AbortSignal,
    maxBytes?: number,
    listedSize?: number,
  ): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of this.remoteFileChunks(
      sandbox,
      filePath,
      signal,
      maxBytes,
      listedSize,
    )) {
      chunks.push(chunk);
      size += chunk.byteLength;
    }
    const content = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return content;
  }

  /** Streams a file in the chunks it arrives in; stopping early cancels the download. */
  private async *remoteFileChunks(
    sandbox: BoatTarget,
    filePath: string,
    signal?: AbortSignal,
    maxBytes?: number,
    listedSize?: number,
  ): AsyncGenerator<Uint8Array> {
    const response = await this.fileResponse(sandbox, filePath, signal, maxBytes, listedSize);
    const reader = response.body?.getReader();
    let finished = false;
    let size = 0;
    try {
      if (maxBytes !== undefined && Number(response.headers.get("content-length")) > maxBytes) {
        throw new SandboxFileTooLargeError(maxBytes);
      }
      if (!reader) {
        finished = true;
        return;
      }
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (maxBytes !== undefined && size > maxBytes) {
          throw new SandboxFileTooLargeError(maxBytes);
        }
        yield value;
      }
      finished = true;
    } finally {
      if (!finished) await reader?.cancel().catch(() => undefined);
      reader?.releaseLock();
    }
  }

  /**
   * The JSON/base64 file endpoint rejects files over 5 MiB and the artifact route files over
   * 50 MiB, and Boat's proxy cuts the artifact route off after about 75 seconds. A file listed
   * over 5 MiB, a larger one, or one the artifact route could not send in time streams from a
   * short-lived URL the sandbox serves itself.
   */
  private async fileResponse(
    sandbox: BoatTarget,
    filePath: string,
    signal: AbortSignal | undefined,
    maxBytes: number | undefined,
    listedSize = 0,
  ) {
    if (listedSize <= BOAT_INLINE_FILE_MAX_BYTES) {
      try {
        const { raw } = await this.whenRunnable(sandbox, signal, () =>
          this.client.artifactRaw(
            { sandboxId: sandbox.id, path: filePath },
            signal ? { signal } : undefined,
          ),
        );
        return raw;
      } catch (error) {
        if (isArtifactTooLarge(error)) {
          if (maxBytes !== undefined && maxBytes < BOAT_ARTIFACT_MAX_BYTES) {
            throw new SandboxFileTooLargeError(maxBytes);
          }
        } else if (!(error instanceof SandboxUnresponsiveError)) throw error;
      }
    }
    return this.signedDownload(sandbox, filePath, signal);
  }

  private async signedDownload(
    sandbox: BoatTarget,
    filePath: string,
    signal: AbortSignal | undefined,
    timeoutMs = BOAT_TRANSFER_TIMEOUT_MS,
  ): Promise<Response> {
    signal?.throwIfAborted();
    // Start the transfer timer after the initial wake and URL mint so waking an archived sandbox
    // does not consume the download's byte-transfer window.
    let timeout: AbortSignal | undefined;
    let downloadSignal: AbortSignal | undefined = signal;
    let deadline = Number.POSITIVE_INFINITY;
    let attempts = 0;
    let lastHost: string | undefined;

    let fetched: { response: Response; url: URL };
    try {
      fetched = await retry(
        async () => {
          attempts += 1;
          signal?.throwIfAborted();
          const mintSignal = attempts === 1 ? signal : downloadSignal;
          const signed = await this.whenRunnable(sandbox, mintSignal, () =>
            this.client.createDownloadUrl(
              { sandboxId: sandbox.id, fileUrlRequest: { path: filePath } },
              mintSignal ? { signal: mintSignal } : undefined,
            ),
          );
          const url = signedFileUrl(signed, "download", filePath);
          lastHost = url.hostname;
          if (!timeout) {
            timeout = AbortSignal.timeout(timeoutMs);
            downloadSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
            deadline = Date.now() + timeoutMs;
          }
          const activeTimeout = timeout;
          let response: Response;
          try {
            response = await fetch(url, {
              method: "GET",
              credentials: "omit",
              // Never follow redirects, but surface 3xx as a non-retryable HTTP response rather
              // than a fetch rejection that looks like a retryable transport error.
              redirect: "manual",
              signal: downloadSignal,
            });
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            const timedOut = activeTimeout.aborted;
            const code = timedOut ? undefined : safeTransportCode(error);
            throw new BoatDownloadAttemptError({
              publicError: downloadFailure(signal, activeTimeout) as Error,
              retryable: !timedOut && !(code && TLS_CERTIFICATE_CODES.has(code)),
              host: url.hostname,
              reason: timedOut ? "timeout" : "transport",
              code,
            });
          }
          if (!response.ok) {
            const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
            await response.body?.cancel().catch(() => undefined);
            throw new BoatDownloadAttemptError({
              publicError: transferError("download", response.status, retryAfterMs),
              retryable:
                isRetryableTransferStatus(response.status) &&
                !activeTimeout.aborted &&
                (retryAfterMs === undefined || retryAfterMs <= BOAT_DOWNLOAD_MAX_RETRY_AFTER_MS),
              host: url.hostname,
              reason: "http",
              status: response.status,
              retryAfterMs,
            });
          }
          return { response, url };
        },
        {
          attempts: BOAT_DOWNLOAD_ATTEMPTS,
          delayMs: (attempt, error) => downloadRetryDelayMs(attempt, error),
          delay: (ms) => waitWithSignal(ms, downloadSignal),
          signal,
          retryable: (error) => {
            if (!(error instanceof BoatDownloadAttemptError) || !error.retryable) return false;
            if (signal?.aborted || timeout?.aborted) return false;
            return Date.now() + downloadRetryDelayMs(attempts - 1, error) < deadline;
          },
          onRetry: (error, attempt, delayMs) => {
            if (!(error instanceof BoatDownloadAttemptError)) return;
            getLogger().warn("sandbox.download_retry", {
              provider: "boat",
              "sandbox.id": sandbox.id,
              attempt: attempt + 1,
              maxAttempts: BOAT_DOWNLOAD_ATTEMPTS,
              host: error.host,
              reason: error.reason,
              ...(error.status !== undefined ? { status: error.status } : {}),
              ...(error.code ? { code: error.code } : {}),
              delayMs,
            });
          },
        },
      );
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof BoatDownloadAttemptError) {
        getLogger().warn("sandbox.download_failed", {
          provider: "boat",
          "sandbox.id": sandbox.id,
          attempts,
          host: error.host,
          reason: error.reason,
          ...(error.status !== undefined ? { status: error.status } : {}),
          ...(error.code ? { code: error.code } : {}),
        });
        throw error.publicError;
      }
      if (timeout?.aborted) {
        getLogger().warn("sandbox.download_failed", {
          provider: "boat",
          "sandbox.id": sandbox.id,
          attempts,
          ...(lastHost ? { host: lastHost } : {}),
          reason: "timeout",
        });
        throw downloadFailure(signal, timeout);
      }
      const status = boatApiStatus(error);
      getLogger().warn("sandbox.download_failed", {
        provider: "boat",
        "sandbox.id": sandbox.id,
        attempts,
        phase: "sign",
        ...(lastHost ? { host: lastHost } : {}),
        reason: status !== undefined ? "http" : "sign",
        ...(status !== undefined ? { status } : {}),
      });
      throw error;
    }

    const { response, url } = fetched;
    if (!response.body) return response;
    // The body keeps arriving long after the headers, so a dropped connection or this download's
    // own time limit can still end it there.
    const activeTimeout = timeout!;
    const reader = response.body.getReader();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let read: ReadableStreamReadResult<Uint8Array>;
        try {
          read = await reader.read();
        } catch (error) {
          if (cancelled) return;
          if (!signal?.aborted) {
            const timedOut = activeTimeout.aborted;
            const code = timedOut ? undefined : safeTransportCode(error);
            getLogger().warn("sandbox.download_failed", {
              provider: "boat",
              "sandbox.id": sandbox.id,
              phase: "body",
              host: url.hostname,
              reason: timedOut ? "timeout" : "transport",
              ...(code ? { code } : {}),
            });
          }
          controller.error(downloadFailure(signal, activeTimeout));
          return;
        }
        if (cancelled) return;
        if (read.done) controller.close();
        else controller.enqueue(read.value);
      },
      cancel(reason) {
        cancelled = true;
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: response.status, headers: response.headers });
  }

  private async runCommand(
    sandbox: BoatTarget,
    command: string,
    cwd: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
    background = false,
  ): Promise<BoatCommandResult> {
    const { id } = sandbox;
    const marker = `/tmp/rakazo-command-${randomUUID()}.completed-124`;
    const wrapped = timeoutCommand(command, timeoutMs, marker);
    const timeoutSeconds = Math.ceil(timeoutMs / 1_000);
    const detached = background || timeoutSeconds + 5 > BOAT_API_COMMAND_TIMEOUT_SECONDS;
    try {
      const response = await this.whenRunnable(sandbox, signal, () =>
        this.client.command(
          {
            sandboxId: id,
            commandRequest: {
              command: wrapped,
              cwd,
              ...(detached
                ? { detached: true }
                : {
                    timeoutSeconds: Math.min(timeoutSeconds + 5, BOAT_API_COMMAND_TIMEOUT_SECONDS),
                  }),
            },
          },
          signal ? { signal } : undefined,
        ),
      );
      const result = isFinishedCommand(response)
        ? commandResponse(response)
        : await this.waitForCommand(id, response.processId, timeoutMs + 10_000, signal);
      if (result.exitCode !== 0 && systemDamaged(result.stderr)) {
        // The next start checks it again rather than trust an earlier preparation.
        this.prepared.delete(id);
        await this.logDamaged(id);
        throw new SandboxDamagedError({ cause: new Error(commandFailure(result)) });
      }
      if (result.exitCode !== 124 || result.timedOut) return result;
      const completed = await this.rawCommand(id, `test -f ${shellQuote(marker)}`, 10);
      if (completed.exitCode === 0) {
        await this.rawCommand(id, `rm -f -- ${shellQuote(marker)}`, 10).catch(() => undefined);
        return result;
      }
      return { ...result, timedOut: true };
    } catch (error) {
      // A detached command outlives a follow that failed, so it is stopped too.
      if (detached || signal?.aborted || isAbortError(error)) {
        await this.terminateCommand(id, marker).catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * What Boat says about a machine that cannot start programs. A restore that never finished
   * (`hydrated` false long after a start) or saves that keep failing point at Boat's storage.
   */
  private async logDamaged(id: string): Promise<void> {
    const sandbox = await this.client
      .get({ sandboxId: id }, { signal: AbortSignal.timeout(BOAT_GONE_CHECK_TIMEOUT_MS) })
      .then(({ sandbox }) => sandbox)
      .catch(() => undefined);
    getLogger().warn("sandbox.damaged", {
      provider: "boat",
      ...(sandbox
        ? {
            state: sandbox.state,
            hydrated: sandbox.hydrated,
            lastSnapshotStatus: sandbox.lastSnapshotStatus ?? undefined,
            stopStatus: sandbox.stop?.status,
            health: sandbox.health,
          }
        : {}),
    });
  }

  /** Waits for a detached command on its output stream, or by polling when that is unavailable. */
  private async waitForCommand(
    id: string,
    processId: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BoatCommandResult> {
    const deadline = Date.now() + timeoutMs;
    return (
      (await this.followCommand(id, processId, deadline, signal)) ??
      this.pollCommand(id, processId, deadline, signal)
    );
  }

  /**
   * The command's result from Boat's output stream, which costs one request per ten minutes.
   * Undefined at the deadline, or when Boat refused or ended the stream without the command's
   * exit; status polls then stop the command or read how it ended.
   */
  private async followCommand(
    id: string,
    processId: number,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<BoatCommandResult | undefined> {
    const { FetchError, followCommand } = await boatSdk();
    const timeout = AbortSignal.timeout(Math.max(deadline - Date.now(), 0));
    const output = { stdout: "", stderr: "" };
    try {
      for await (const frame of followCommand(
        // The helper only attaches; this client's attach waits out Boat's rate limit.
        this.client as Pick<BoatApi, "attachCommandRaw"> as BoatApi,
        id,
        processId,
        { signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
      )) {
        if (frame.type === "stdout" || frame.type === "stderr") {
          output[frame.type] = utf8Tail(`${output[frame.type]}${frame.data ?? ""}`);
        } else if (frame.type === "exit") {
          return { ...output, exitCode: frame.exitCode ?? 1, timedOut: false };
        } else if (frame.type === "error") {
          return undefined;
        }
      }
    } catch (error) {
      // A rate limit, or the SDK's own idle timer ending the attach (on its request, or while it
      // waits at the request gate), leaves the command to status polls too.
      const unavailable =
        timeout.aborted ||
        error instanceof BoatApiError ||
        error instanceof SandboxRateLimitError ||
        isAbortError(error instanceof FetchError ? error.cause : error);
      if (signal?.aborted || !unavailable) throw error;
    }
    return undefined;
  }

  private async pollCommand(
    id: string,
    processId: number,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<BoatCommandResult> {
    for (let pause = 500; ; pause = nextPoll(pause)) {
      if (signal?.aborted) throw signal.reason ?? new Error("command aborted");
      const status = await this.client
        .commandStatus(
          { sandboxId: id, processId, tailBytes: BOAT_COMMAND_TAIL_BYTES },
          signal ? { signal } : undefined,
        )
        .catch((error: unknown) => {
          // The machine stopped under the command, which ended with it; running it again could
          // repeat what it already did, so the caller retries later instead.
          throw notRunning(error) ? new SandboxUnavailableError({ cause: error }) : error;
        });
      if (!status.running) {
        return {
          stdout: status.stdout,
          stderr: status.stderr,
          exitCode: status.exitCode ?? 1,
          timedOut: false,
        };
      }
      if (Date.now() >= deadline) {
        const pid = status.pid ?? processId;
        await this.rawCommand(
          id,
          `kill -TERM -- -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null || true`,
          10,
        ).catch(() => undefined);
        return { stdout: status.stdout, stderr: status.stderr, exitCode: 124, timedOut: true };
      }
      await delay(pause, undefined, signal ? { signal } : undefined);
    }
  }

  private async terminateCommand(id: string, marker: string): Promise<void> {
    const pattern = marker.replace("rakazo", "[r]akazo");
    await this.rawCommand(
      id,
      `pkill -TERM -f ${shellQuote(pattern)} 2>/dev/null || true; sleep 0.2; pkill -KILL -f ${shellQuote(pattern)} 2>/dev/null || true`,
      10,
    );
  }

  private async rawCommand(id: string, command: string, timeoutSeconds: number) {
    // Bounds the wait for a rate-limited Boat too, so cancellation cleanup cannot hang on it.
    const response = await this.client.command(
      { sandboxId: id, commandRequest: { command, timeoutSeconds } },
      { signal: AbortSignal.timeout(timeoutSeconds * 1_000 + 5_000) },
    );
    if (!isFinishedCommand(response)) {
      return this.waitForCommand(id, response.processId, timeoutSeconds * 1_000 + 5_000);
    }
    return commandResponse(response);
  }

  private ref(id: string, botId: string, fresh: boolean): ComputerRef {
    return { id, botId, kind: "boat", providerRef: id, fresh };
  }

  private id(computer: ComputerRef): string {
    return computer.providerRef || computer.id;
  }

  private target(computer: ComputerRef): BoatTarget {
    return { id: this.id(computer), startSize: computer.startSize, trial: computer.trial };
  }

  private forget(id: string): void {
    this.pendingProvisions.delete(id);
    this.prepared.delete(id);
    this.preparations.delete(id);
  }
}

/**
 * A signed download that ended without its file. The caller's cancellation stays as it is; Boat
 * not delivering in time or dropping the connection is reported as unresponsive, without the
 * transport error, which can carry the signed URL.
 */
function downloadFailure(signal: AbortSignal | undefined, timeout: AbortSignal): unknown {
  if (signal?.aborted) return signal.reason;
  return new SandboxUnresponsiveError(
    timeout.aborted ? "Boat file download timed out" : "Boat file download failed",
  );
}

/** Why a setup command failed, without its full output: a timeout, or the exit code and last line. */
function commandFailure(result: BoatCommandResult): string {
  if (result.timedOut) return "timed out";
  const last = (result.stderr || result.stdout).trim().split("\n").at(-1)?.slice(0, 300);
  return last ? `exit ${result.exitCode}: ${last}` : `exit ${result.exitCode}`;
}

/**
 * Boat's runner starts each command with `systemd-run` and sources the machine's environment
 * before our command line runs. These failures come from that, so the machine's system files are
 * missing or broken; the command itself never started. A machine whose user is missing from
 * `/etc/passwd` has lost its system files the same way.
 */
const BOAT_SYSTEM_DAMAGED =
  /^(?:Executable not found in \$PATH: "systemd-run"|ENOENT: no such file or directory, posix_spawn 'systemd-run'|environment: line \d+: \/usr\/bin\/[\w.-]+: cannot execute: required file not found|sudo: you do not exist in the passwd database)$/m;

function systemDamaged(stderr: string): boolean {
  return BOAT_SYSTEM_DAMAGED.test(stderr);
}

/** The disk failure a command's error output reports, read from each line's reason, not its paths. */
function diskFailure(output: string): "disk_full" | "disk_error" | undefined {
  const reasons = output.split("\n").map((line) => line.slice(line.lastIndexOf(": ") + 2).trim());
  if (reasons.includes("No space left on device")) return "disk_full";
  if (
    reasons.some((reason) =>
      [
        "Input/output error",
        "Transport endpoint is not connected",
        "Read-only file system",
      ].includes(reason),
    )
  )
    return "disk_error";
  return undefined;
}

/** How a listing command ended. Its output is file names, never an error message. */
function commandStatus(result: BoatCommandResult): string {
  if (result.timedOut) return "timed out";
  if (result.exitCode === BOAT_LISTING_UNREADABLE) return "an entry could not be read";
  const reasons = errorReasons(result.stderr);
  return reasons ? `exit ${result.exitCode}: ${reasons}` : `exit ${result.exitCode}`;
}

/**
 * The system errors find and tar ended with, such as `No space left on device`, without the
 * workspace paths they name.
 */
function errorReasons(stderr: string): string {
  const reasons = new Set<string>();
  for (const line of stderr.split("\n")) {
    const reason = line.slice(line.lastIndexOf(": ") + 2).trim();
    if (line.includes(": ") && /^[A-Za-z][A-Za-z /]{0,79}$/.test(reason)) reasons.add(reason);
  }
  return [...reasons].slice(0, 3).join("; ");
}

/** Each step of bringing back a sandbox that stopped answering; none is a failure by itself. */
function logRecovery(
  step: "wait" | "answered" | "deferred" | "force_stop" | "resumed" | "gone",
  reason?: string,
): void {
  getLogger().warn("sandbox.recover", { provider: "boat", step, ...(reason ? { reason } : {}) });
}

/** State changes only, never each poll. Keep provider responses and stop errors out of logs. */
function sandboxWaitLog(id: string, operation: "start" | "stop") {
  const startedAt = Date.now();
  let previous: string | undefined;
  return (
    sandbox: BoatMachine,
    outcome: "waiting" | "completed" | "failed" | "force_stop" = "waiting",
    error?: Error,
  ) => {
    if (outcome === "completed" && previous === undefined) return;
    const state = {
      state: sandbox.state,
      hydrated: sandbox.hydrated ?? null,
      lastSnapshotStatus: sandbox.lastSnapshotStatus ?? null,
      stopStatus: sandbox.stop?.status ?? null,
      snapshotCompletedAt: sandbox.snapshotCompletedAt?.toISOString() ?? null,
      lastSnapshotAttemptAt: sandbox.lastSnapshotAttemptAt?.toISOString() ?? null,
      stopRequestedAt: sandbox.stop?.requestedAt?.toISOString() ?? null,
      stopLastAttemptAt: sandbox.stop?.lastAttemptAt?.toISOString() ?? null,
    };
    const signature = JSON.stringify(state);
    if (outcome === "waiting" && signature === previous) return;
    previous = signature;
    const bindings = {
      provider: "boat",
      "sandbox.id": id,
      operation,
      outcome,
      durationMs: Date.now() - startedAt,
      ...state,
    };
    if (error) {
      // A background caller may retry this wait; only its operation boundary knows it failed.
      getLogger().warn("sandbox.wait", {
        ...bindings,
        error,
      });
    } else {
      getLogger().info("sandbox.wait", bindings);
    }
  };
}

class BoatDownloadAttemptError extends Error {
  readonly publicError: Error;
  readonly retryable: boolean;
  readonly host: string;
  readonly reason: "http" | "transport" | "timeout";
  readonly status?: number;
  readonly code?: string;
  readonly retryAfterMs?: number;

  constructor(details: {
    publicError: Error;
    retryable: boolean;
    host: string;
    reason: "http" | "transport" | "timeout";
    status?: number;
    code?: string;
    retryAfterMs?: number;
  }) {
    super(details.publicError.message);
    this.publicError = details.publicError;
    this.retryable = details.retryable;
    this.host = details.host;
    this.reason = details.reason;
    this.status = details.status;
    this.code = details.code;
    this.retryAfterMs = details.retryAfterMs;
  }
}

function isRetryableTransferStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function downloadRetryDelayMs(attempt: number, error: unknown): number {
  const base =
    BOAT_DOWNLOAD_RETRY_DELAYS_MS[Math.min(attempt, BOAT_DOWNLOAD_RETRY_DELAYS_MS.length - 1)] ??
    750;
  if (error instanceof BoatDownloadAttemptError && error.retryAfterMs !== undefined) {
    return Math.max(base, error.retryAfterMs);
  }
  return base;
}

const SAFE_TRANSPORT_CODE = /^[A-Z0-9_]{2,40}$/;

function boatApiStatus(error: unknown): number | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (current instanceof BoatApiError) return current.response.status;
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

/** Extracts a short OS/undici transport code without exposing raw error messages or signed URLs. */
function safeTransportCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = "code" in current ? current.code : undefined;
    if (typeof code === "string" && SAFE_TRANSPORT_CODE.test(code)) return code;
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

/** A signed transfer Boat failed on its side is an outage there, like any other Boat call. */
function transferError(
  direction: "upload" | "download",
  status: number,
  retryAfterMs?: number,
): Error {
  if (status === 429) return new SandboxRateLimitError({ retryAfterMs });
  const message = `Boat file ${direction} failed (HTTP ${status})`;
  return status >= 500 ? new SandboxUnresponsiveError(message) : new Error(message);
}

/** The end of `text` within the byte budget a status poll reads, never splitting a character. */
function utf8Tail(text: string): string {
  if (text.length * 3 <= BOAT_COMMAND_TAIL_BYTES) return text;
  const bytes = Buffer.from(text);
  if (bytes.length <= BOAT_COMMAND_TAIL_BYTES) return text;
  let start = bytes.length - BOAT_COMMAND_TAIL_BYTES;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString();
}

/** Boat refusing a machine type becomes the neutral size error; anything else is unchanged. */
function notRunning(error: unknown): error is BoatApiError {
  return error instanceof BoatApiError && BOAT_NOT_RUNNING_CODES.has(error.code ?? "");
}

function restoreRetryDelayMs(error: unknown): number {
  return Math.max(boatRetryAfterMs(error) ?? 0, BOAT_RESTORE_RETRY_MS);
}

/** Preserves the caller's exact abort reason instead of Node's generic AbortError wrapper. */
async function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw error;
  }
}

function boatSizeError(error: unknown): unknown {
  if (!(error instanceof BoatApiError)) return error;
  if (error.code === "machine_class_plan_required") {
    return new SandboxSizeUnavailableError("not_offered", { cause: error });
  }
  if (error.code === "type_too_small") {
    return new SandboxSizeUnavailableError("too_small", { cause: error });
  }
  if (error.code === "resume_failed" && /\bdoes not fit any available\b/i.test(error.message)) {
    return new SandboxDiskTooLargeError({ cause: error });
  }
  return error;
}

function timeoutCommand(command: string, timeoutMs: number, marker: string): string {
  const seconds = Math.max(timeoutMs / 1_000, 0.001);
  const completionScript =
    '"$@"; status=$?; if [ "$status" -eq 124 ]; then : > "$0"; fi; exit "$status"';
  return [
    "timeout",
    "--kill-after=1s",
    `${seconds}s`,
    "sh",
    "-c",
    completionScript,
    marker,
    "bash",
    "-lc",
    command,
  ]
    .map(shellQuote)
    .join(" ");
}

function isFinishedCommand(response: Command200Response): response is CommandResponse {
  return response.type === "command.finished";
}

function commandResponse(response: CommandResponse): BoatCommandResult {
  return {
    stdout: response.stdout,
    stderr: response.stderr,
    exitCode: response.exitCode ?? 1,
    timedOut: response.timedOut,
  };
}

function configureBoatWorkspaceCommand(): string {
  return `mkdir -p ${shellQuote(BOAT_BROWSER_PROFILES)} && ${commandEnvDirectoryCommand()}`;
}

/**
 * What a computer snapshot captures, in order: the same setup `prepare` repeats, then a check.
 * The page browser's own files are left to `prepare`, so changing them never rebuilds this.
 */
const BOAT_COMPUTER_SETUP = [
  configureBoatWorkspaceCommand(),
  PREPARE_LINUX_DESKTOP,
  installAgentBrowserCommand(),
  VERIFY_LINUX_DESKTOP,
] as const;

export const BOAT_COMPUTER_SNAPSHOT = computerSnapshotName(BOAT_COMPUTER_SETUP);

/** Only `user` may list or read command environment files. */
function commandEnvDirectoryCommand(): string {
  const directory = shellQuote(BOAT_COMMAND_ENV);
  return `mkdir -p -m 700 ${directory} && chmod 700 ${directory}`;
}

/** Exit status of a listing that met an entry it could not read. */
const BOAT_LISTING_UNREADABLE = 3;

/**
 * Runs `find` with its records on fd 3 and its errors captured. It exits 1 for any error, but
 * an entry that vanished mid-walk leaves the rest of the listing intact, as do the `skippable`
 * errors a caller names. Anything else, such as an unreadable entry or a listing it could not
 * finish writing, fails the listing.
 */
function boatListingWalk(
  find: string,
  skippable: string[] = [],
  format = FIND_ENTRY_FORMAT,
): string {
  const tolerated = grepLineEndings([VANISHED_ENTRY_ERROR, ...skippable]);
  return [
    `errors=$(${find} -printf '${format}' 2>&1 >&3 3>&-)`,
    "status=$?",
    'if [ "$status" -eq 1 ]; then',
    `  if ! printf '%s\\n' "$errors" | grep -qv ${tolerated}; then status=0;`,
    `  elif printf '%s\\n' "$errors" | grep -q 'Permission denied$'; then status=${BOAT_LISTING_UNREADABLE}; fi`,
    "fi",
    'if [ "$status" -ne 0 ]; then printf \'%s\\n\' "$errors" >&2; fi',
    'exit "$status"',
  ].join("\n");
}

/** Exit status of a listing whose folder is not there. */
const BOAT_LISTING_MISSING = 2;

/** Lists a directory's files and folders, following links as the file browser shows them. */
function listBoatFilesCommand(directory: string): string {
  return [
    "set -o pipefail",
    `directory=${shellQuote(directory)}`,
    `test -d "$directory" || exit ${BOAT_LISTING_MISSING}`,
    "{",
    "exec 3>&1",
    // A link that loops is left out, like a broken one.
    boatListingWalk('find -L "$directory" -mindepth 1 -maxdepth 1 \\( -type f -o -type d \\)', [
      "Too many levels of symbolic links",
    ]),
    "} | base64 -w0",
  ].join("\n");
}

/** Gives the owner write access to everything in the workspace; find does not follow links. */
export const BOAT_WRITABLE_WORKSPACE_COMMAND = `find ${shellQuote(BOAT_WORKSPACE)} \\( -type f -o -type d \\) ! -perm -0200 -exec chmod u+w -- {} + 2>/dev/null || true`;

/** Exit statuses of an archive command that refused a workspace over the export's limits. */
const BOAT_ARCHIVE_TOO_MANY_FILES = 4;
const BOAT_ARCHIVE_TOO_MANY_BYTES = 5;

/**
 * Writes every regular workspace file, without the browser caches exports skip, to one gzipped
 * pax tar at `archive`. The same walk as a listing chooses the files, and a workspace over
 * `limits` is refused from that walk before anything is archived. tar stores hard links as
 * files and symbolic links are never selected. A file that vanished or changed mid-archive is
 * tolerated as the listing tolerates one that vanished mid-walk; any other error fails it.
 */
export function archiveBoatWorkspaceCommand(
  archive: string,
  options: { limits?: WorkspaceExportLimits; workspace?: string } = {},
): string {
  const { limits, workspace = BOAT_WORKSPACE } = options;
  // Boat has always accepted a file that shrank mid-archive.
  const tolerated = grepLineEndings([...ARCHIVE_TOLERATED_ERRORS, "padding with zeros"]);
  const cleanup = 'rm -f -- "$archive.list" "$archive.sizes" "$archive.errors"';
  return [
    `archive=${shellQuote(archive)}`,
    // Archives an interrupted export left behind.
    `find /tmp -maxdepth 1 -name '${path.basename(BOAT_ARCHIVE_PREFIX)}*' -mmin +60 -delete 2>/dev/null`,
    `cd ${shellQuote(workspace)} || exit 2`,
    'exec 3> "$archive.list" || exit 2',
    // Names start with `./`, so tar never reads one as an option.
    "(",
    boatListingWalk(
      // Excluded home content is neither counted toward the limits nor read.
      `${workspaceSaveFindCommand()} -fprintf "$archive.sizes" '%s\\n'`,
      [],
      "%p\\0",
    ),
    `) || { status=$?; ${cleanup}; exit "$status"; }`,
    "exec 3>&-",
    ...(limits
      ? [
          `if [ "$(wc -l < "$archive.sizes")" -gt ${Math.floor(limits.maxFiles)} ]; then ${cleanup}; exit ${BOAT_ARCHIVE_TOO_MANY_FILES}; fi`,
          `if [ "$(awk '{ total += $1 } END { printf "%.0f", total }' "$archive.sizes")" -gt ${Math.floor(limits.maxBytes)} ]; then ${cleanup}; exit ${BOAT_ARCHIVE_TOO_MANY_BYTES}; fi`,
        ]
      : []),
    'tar --create --format=pax --null --no-recursion --hard-dereference --files-from="$archive.list" --use-compress-program="gzip -1" --file="$archive" 2> "$archive.errors"',
    "status=$?",
    'if [ "$status" -eq 1 ]; then status=0;',
    `elif [ "$status" -eq 2 ] && ! grep -qv ${tolerated} "$archive.errors"; then status=0;`,
    `elif grep -q 'Permission denied$' "$archive.errors"; then status=${BOAT_LISTING_UNREADABLE}; fi`,
    'if [ "$status" -ne 0 ]; then cat "$archive.errors" >&2; fi',
    cleanup,
    'exit "$status"',
  ].join("\n");
}

function parseBoatFileEntries(listing: Uint8Array, directory: string): ComputerFileEntry[] {
  return parseFindEntries(Buffer.from(listing).toString("utf8"))
    .filter((entry) => entry.type === "f" || entry.type === "d")
    .map((entry): ComputerFileEntry => {
      const kind = entry.type === "d" ? "dir" : "file";
      return {
        path: normalizeWorkspacePath(path.posix.join(directory, entry.path)),
        kind,
        size: entry.size,
        ...(kind === "file" && (entry.mode & 0o111) !== 0 ? { executable: true } : {}),
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Boat's file capability URLs are secrets. Confine them to Boat's sandbox hosts; callers never
 * forward API credentials, follow redirects, or expose transport errors containing them.
 */
function signedFileUrl(
  signed: FileUrlResponse,
  direction: "upload" | "download",
  filePath: string,
): URL {
  const invalid = () => new Error(`Boat returned an invalid file ${direction} URL`);
  let url: URL;
  try {
    url = new URL(signed.url);
  } catch {
    throw invalid();
  }
  if (
    !signed.ok ||
    signed.type !== `file.${direction}_url` ||
    signed.method !== (direction === "upload" ? "PUT" : "GET") ||
    signed.path !== filePath ||
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".on.boat.dev") ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    url.hash
  )
    throw invalid();
  return url;
}

/** The artifact route refuses files over its size cap with this error. */
function isArtifactTooLarge(error: unknown): boolean {
  return (
    error instanceof BoatApiError &&
    (error.response.status === 413 ||
      (error.response.status === 400 && error.code === "artifact_failed"))
  );
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /aborted/i.test(error.message));
}
