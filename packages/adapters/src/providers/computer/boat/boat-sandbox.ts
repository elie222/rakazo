import { randomUUID } from "node:crypto";
import path from "node:path";
import type { SavedSnapshot } from "@boatdev/sdk";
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
  SandboxUnavailableError,
  SandboxUnresponsiveError,
  WorkspaceSaveFailedError,
} from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { bestEffort, getLogger } from "@rakazo/logging";
import {
  installAgentBrowserCommand,
  installPageBrowserCommand,
} from "../../../browser/page-browser-install.js";
import {
  BASE_SNAPSHOT_BUILD_TIMEOUT_MS,
  BaseSnapshotCache,
  computerSnapshotName,
} from "../../../computers/computer-base-snapshot.js";
import { ComputerPreparation } from "../../../computers/computer-preparation.js";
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
import type { BoatKey, BoatSandboxSdk } from "./boat-client.js";
import { BOAT_GONE_CHECK_TIMEOUT_MS, createBoatClient, nextPoll } from "./boat-client.js";
import { commandFailure, diskFailure } from "./boat-command-result.js";
import { BoatCommands, isAbortError } from "./boat-commands.js";
import {
  boatComputer,
  boatComputerSize,
  boatDevSandboxMachineType,
  boatDevSandboxSize,
  boatMachineType,
} from "./boat-computer.js";
import { BoatApiError, boatCwdMissing } from "./boat-errors.js";
import { BOAT_HOME, BOAT_WORKSPACE, BoatFiles } from "./boat-files.js";
import type { BoatTarget } from "./boat-lifecycle.js";
import {
  BOAT_TTL_SECONDS,
  BoatLifecycle,
  boatSizeError,
  boatStopInProgress,
  logRecovery,
  pollDelay,
  RUNNABLE_STATES,
} from "./boat-lifecycle.js";
import { listBoatStoppedFiles, readBoatStoppedFile } from "./boat-stopped-file.js";

export { archiveBoatWorkspaceCommand, BOAT_WRITABLE_WORKSPACE_COMMAND } from "./boat-files.js";

const DISPLAY_START = 20;
const BOAT_BROWSER_PROFILES = `${BOAT_WORKSPACE}/.browser-profiles`;
/** Outside the workspace so checkpoints never carry it. Boat runs every command as `user`. */
const BOAT_COMMAND_ENV = "/home/user/.rakazo-command-env";
/** Boat archives an abandoned build sandbox soon after a crashed build. */
const BOAT_SNAPSHOT_BUILD_TTL_SECONDS = 30 * 60;
/**
 * How long Boat may stay in `archiving` during a `discardUnsaved` stop before we force-stop it.
 * Well under the 5-minute suspension claim window so a forced stop never outlives its lease.
 */
const STALLED_ARCHIVE_FORCE_MS = 90_000;

export class BoatSandboxProvider extends LinuxDesktopSandbox implements SandboxProvider {
  billsWhileRunning(): boolean {
    return true;
  }

  private readonly client: BoatSandboxSdk;
  private readonly lifecycle: BoatLifecycle;
  private readonly commands: BoatCommands;
  private readonly files: BoatFiles;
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
      const result = await this.commands.runCommand(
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
      const hosted = await this.lifecycle.whenRunnable(sandbox, context.signal, () =>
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
        const result = await this.commands.runCommand(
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
          await this.commands.removeFile(id, inputFile);
        }
      }
    },
  });
  private readonly pendingProvisions = new Map<string, Promise<ComputerRef>>();
  private readonly preparations = new ComputerPreparation("Boat workspace");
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
    this.lifecycle = new BoatLifecycle(this.client);
    this.commands = new BoatCommands(this.client, this.lifecycle, this.preparations);
    this.files = new BoatFiles(this.client, this.lifecycle, this.commands);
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
      beginWorkspaceRestore?: () => Promise<void>;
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
      beginWorkspaceRestore?: () => Promise<void>;
      size?: ComputerSize;
      trial?: boolean;
    },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    const type = boatMachineType(request.size, request.trial);
    if (request.providerRef && request.providerKind === "boat") {
      try {
        const running = await this.lifecycle.ensureRunnable(request.providerRef, context.signal, {
          savedAt: request.savedAt,
          beginWorkspaceRestore: request.beginWorkspaceRestore,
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
    getLogger().info("sandbox.deadline", {
      provider: "boat",
      "sandbox.id": created.sandbox.id,
      outcome: "created",
      archiveAfter: created.sandbox.archiveAfter?.toISOString(),
      ttlSeconds: created.ttlSeconds,
    });
    await recordUnreferencedMachine(this.machines, {
      provider: "boat",
      machineId: created.sandbox.id,
      homeKey: request.botId,
    });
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
      await this.lifecycle.ensureRunnable(sandbox.id, signal);
      for (const command of BOAT_COMPUTER_SETUP) {
        const result = await this.commands.runCommand(
          sandbox,
          command,
          undefined,
          15 * 60_000,
          signal,
        );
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
      await pollDelay(pause, signal);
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
    return this.preparations.prepare(id, async () => {
      await this.lifecycle.wake(sandbox, context.signal);
      const result = await this.commands.runCommand(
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
      const runtime = await this.commands.runCommand(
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
      const pageBrowser = await this.commands.runCommand(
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
    });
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
      const result = await this.commands.runCommand(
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
        await this.commands.removeFile(id, envFile!);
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
    return this.files.listFiles(this.target(computer), directory, context);
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array> {
    return this.files.readFile(this.target(computer), filePath, context, options);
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
    await this.files.writeFiles(this.target(computer), [file], context);
  }

  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ): AsyncIterable<PortableFile | StreamedPortableFile> {
    const sandbox = this.target(computer);
    await this.desktops.stopBrowsers(computer, context).catch((error: unknown) => {
      const reason = diskFailure(error instanceof Error ? error.message : String(error));
      throw reason ? new WorkspaceSaveFailedError(reason, { cause: error }) : error;
    });
    yield* this.files.exportWorkspace(sandbox, context, limits);
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<void> {
    const sandbox = this.target(computer);
    await this.desktops.stopBrowsers(computer, context);
    await this.files.importWorkspace(sandbox, files, context, !computer.fresh);
  }

  keepAlive(computer: ComputerRef) {
    return this.lifecycle.extendDeadline(this.id(computer), "heartbeat");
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
      if (!RUNNABLE_STATES.has(sandbox.state)) {
        getLogger().info("sandbox.deadline", {
          provider: "boat",
          "sandbox.id": sandbox.id,
          outcome: "not_running",
          reason: context.forExecution ? "execution" : "status",
          state: sandbox.state,
          archiveAfter: sandbox.archiveAfter?.toISOString(),
          stoppedAt: sandbox.stoppedAt?.toISOString(),
          snapshotCompletedAt: sandbox.snapshotCompletedAt?.toISOString(),
        });
        return false;
      }
      // The guest answers commands, but Boat still retries its stop; reuse is uncertain.
      if (boatStopInProgress(sandbox)) {
        throw new SandboxUnavailableError({
          cause: new Error(`Boat ${this.id(computer)} has a stop in progress`),
        });
      }
      if (
        context.forExecution &&
        sandbox.archiveAfter &&
        sandbox.archiveAfter.getTime() - Date.now() <= 30 * 60_000
      ) {
        // The idle job that normally sends heartbeats moves back on every short run.
        // A failed extension is logged and retried on the next use, not a missing VM.
        await bestEffort(
          "extend active computer deadline",
          this.lifecycle.extendDeadline(sandbox.id, "execution", sandbox.archiveAfter),
        );
      }
      return true;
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
        await this.client.stop(
          { sandboxId: id, stopRequest: { exact: true } },
          { signal: context.signal },
        );
      }
      let forced = false;
      let archivingSince: number | undefined;
      await this.lifecycle.waitForState(id, new Set(["archived"]), context, async (current) => {
        if (forced || !options?.discardUnsaved) return;
        let reason: string | undefined;
        if (current.stop?.status === "failing") {
          reason = "stop_refused";
        } else if (current.state === "archiving") {
          archivingSince ??= Date.now();
          if (Date.now() - archivingSince >= STALLED_ARCHIVE_FORCE_MS) reason = "stop_stalled";
        } else {
          archivingSince = undefined;
        }
        if (!reason) return;
        // Mark before sending so a lost response cannot trigger a second force request.
        forced = true;
        logRecovery("force_stop", reason);
        await this.client.stop(
          { sandboxId: id, stopRequest: { force: true } },
          { signal: context.signal },
        );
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
    const file = request.privateInput ? `${BOAT_COMMAND_ENV}/${randomUUID()}` : null;
    const result = await (async () => {
      if (!file)
        return this.commands.runCommand(target, argv, request.cwd, timeoutMs, context.signal);
      try {
        await this.writePrivateFile(target, file, request.privateInput!, context.signal);
        return await this.commands.runCommand(
          target,
          `exec 0< ${shellQuote(file)} || exit 1; rm -f -- ${shellQuote(file)} || exit 1; ${argv}`,
          request.cwd,
          timeoutMs,
          context.signal,
        );
      } finally {
        await this.commands.removeFile(target.id, file);
      }
    })();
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
    await this.lifecycle.ensureRunnable(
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

  /** Writes a file only `user` can read, into the command environment directory. */
  private async writePrivateFile(
    sandbox: BoatTarget,
    file: string,
    content: string,
    signal: AbortSignal,
  ): Promise<void> {
    // Preparation makes the private directory; repeat it for commands that skipped preparation.
    if (!this.preparations.isReady(sandbox.id)) {
      const result = await this.commands.runCommand(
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
    await this.lifecycle.whenRunnable(sandbox, signal, () =>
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
    this.preparations.forget(id);
  }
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
