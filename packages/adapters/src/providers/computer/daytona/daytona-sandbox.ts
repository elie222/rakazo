import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DaytonaConfig } from "@daytona/sdk";
import type {
  CreateSandboxFromSnapshotOptions,
  CreateSandboxOptions,
  Sandbox,
  SandboxState,
  WaitOptions,
} from "@daytona/sdk/v2";
import type {
  AdapterContext,
  CommandRequest,
  ComputerFileEntry,
  ComputerRef,
  PageBrowserCommand,
  PageBrowserResult,
  PortableFile,
  ProcessEvent,
  SandboxProvider,
  UnreferencedMachine,
  UnreferencedMachineRecords,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError, SandboxUnavailableError } from "@rakazo/adapter-kit";
import { abortableDelay, withAbort } from "@rakazo/core";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { bestEffort, getLogger } from "@rakazo/logging";
import {
  installPageBrowserCommand,
  privatePageInput,
} from "../../../browser/page-browser-install.js";
import { ComputerPreparation } from "../../../computers/computer-preparation.js";
import { describeGraphicalSandbox } from "../../../computers/computer-provider-descriptor.js";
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
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import {
  PAGE_BROWSER_INTERRUPTED,
  screenSessionKey,
} from "../../../computers/screens/computer-screens.js";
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
} from "../../../computers/screens/linux-desktop.js";
import { daytonaRateLimitError } from "./daytona-rate-limit.js";
import { isDaytonaExecutable, walkDaytonaWorkspace } from "./daytona-workspace.js";

const DISPLAY_START = 20;
const DAYTONA_SCREEN_TTL_SECONDS = 3_600;
const DAYTONA_START_TIMEOUT_MS = 120_000;
const DAYTONA_STOP_TIMEOUT_MS = 120_000;
const DAYTONA_DELETE_TIMEOUT_MS = 60_000;
const DAYTONA_POLL_MS = 1_000;
/** How long a cached handle is trusted before Daytona is asked whether the sandbox still runs. */
const DAYTONA_HANDLE_PROBE_MS = 60_000;
/**
 * Daytona pauses even a busy sandbox this long after its last start or renewal, and the limit
 * cannot be turned off. 24 hours is its usual maximum; an organization or plan can set a lower
 * one, and the shorter two still outlast the ten minutes between renewals.
 */
const DAYTONA_TIME_LIMITS_SECONDS = [24 * 60 * 60, 60 * 60, 15 * 60];

export type DaytonaSandbox = Pick<
  Sandbox,
  | "id"
  | "state"
  | "user"
  | "startPending"
  | "persistent"
  | "resetIdleTimer"
  | "lifecyclePolicy"
  | "updateLifecyclePolicy"
  | "refreshData"
  | "start"
  | "resume"
  | "stop"
  | "delete"
> & {
  wait(options?: WaitOptions): Promise<unknown>;
  process: Pick<Sandbox["process"], "run">;
  fs: Pick<Sandbox["fs"], "list" | "stat" | "readBytes" | "writeBytes">;
  ports: Pick<Sandbox["ports"], "signedPreviewLink" | "expireSignedPreviewLinks">;
  computerUse: Pick<Sandbox["computerUse"], "stop">;
};

/** The SDK loads only when Daytona is configured; its errors and constants are read after a call. */
const daytonaSdk = () => import("@daytona/sdk");
const daytonaV2Sdk = () => import("@daytona/sdk/v2");

export interface DaytonaSandboxSdk {
  create(options: CreateSandboxOptions): Promise<DaytonaSandbox>;
  createFromSnapshot(
    snapshot: string,
    options?: CreateSandboxFromSnapshotOptions,
  ): Promise<DaytonaSandbox>;
  get(id: string): Promise<DaytonaSandbox>;
  findByName(name: string): Promise<readonly DaytonaSandbox[]>;
}

type ProviderConfig = {
  snapshot?: string;
  target?: string;
  unreferencedMachines?: UnreferencedMachineRecords;
};

export class DaytonaSandboxProvider extends LinuxDesktopSandbox implements SandboxProvider {
  billsWhileRunning(): boolean {
    return true;
  }

  private readonly client: DaytonaSandboxSdk;
  private readonly boxes = new Map<string, DaytonaSandbox>();
  private readonly checkedAt = new Map<string, number>();
  private readonly connections = new Map<
    string,
    Promise<{ sandbox: DaytonaSandbox; started: boolean }>
  >();
  private readonly homeDirs = new Map<string, string>();
  private readonly workspaceRoots = new Map<string, string>();
  private readonly preparations = new ComputerPreparation("Daytona workspace");
  protected readonly desktops = new LinuxDesktop({
    environment: async (computer) => {
      const sandbox = await this.box(computer);
      const homeDir = await this.userHomeDir(sandbox);
      return {
        homeDir,
        workspaceDir: await this.workspaceRoot(sandbox),
        browserProfilesDir: path.posix.join(await this.workspaceRoot(sandbox), ".browser-profiles"),
        displayStart: DISPLAY_START,
        portStart: 6100,
        // The provider port proxy reaches the isolated sandbox through its network interface.
        bindHost: "0.0.0.0",
      };
    },
    run: async (computer, command, context) => {
      context.signal.throwIfAborted();
      const timeout = Math.max(1, Math.ceil(boundedSandboxCommandTimeoutMs(undefined) / 1_000));
      const result = await (await this.box(computer)).process.run(
        `bash -c ${shellQuote(command)}`,
        { executionTimeoutSeconds: timeout, timeoutSeconds: timeout },
      );
      return {
        code: result.exitCode ?? 1,
        stdout: result.output,
        stderr: result.stderr || result.output,
      };
    },
    runWithInput: async (computer, command, input, timeoutMs, context) => {
      context.signal.throwIfAborted();
      const sandbox = await this.box(computer);
      const page = privatePageInput();
      const timeout = Math.max(1, Math.ceil(timeoutMs / 1_000));
      const created = await sandbox.process.run(page.create, {
        executionTimeoutSeconds: timeout,
        timeoutSeconds: timeout,
      });
      if ((created.exitCode ?? 1) !== 0) throw new Error("Could not prepare browser input");
      try {
        context.signal.throwIfAborted();
        try {
          await sandbox.fs.writeBytes(page.file, Buffer.from(input));
        } catch {
          throw new Error("Could not transfer browser input");
        }
        context.signal.throwIfAborted();
        try {
          const result = await sandbox.process.run(page.run(command), {
            executionTimeoutSeconds: timeout,
            timeoutSeconds: timeout,
          });
          context.signal.throwIfAborted();
          const code = result.reason === "timed_out" ? 124 : (result.exitCode ?? 1);
          return { code, stdout: result.output };
        } catch {
          context.signal.throwIfAborted();
          throw new Error(PAGE_BROWSER_INTERRUPTED);
        }
      } finally {
        let cleaned = false;
        try {
          const result = await sandbox.process.run(page.cleanup, {
            executionTimeoutSeconds: 10,
            timeoutSeconds: 10,
          });
          cleaned = (result.exitCode ?? 1) === 0;
        } catch {}
        if (!cleaned)
          getLogger().warn("sandbox.page_browser", {
            provider: "daytona",
            outcome: "input_cleanup_failed",
          });
      }
    },
    screenUrl: async (computer, port, context) => {
      const preview = await this.screenPreview(
        await this.box(computer),
        screenSessionKey(context),
        port,
      );
      const url = new URL(preview.url);
      url.pathname = "/vnc.html";
      return url.toString();
    },
  });
  private readonly screenPreviews = new Map<
    string,
    { url: string; token: string; expiresAt: number; viewPort: number }
  >();
  private readonly screenPreviewStarts = new Map<
    string,
    Promise<{ url: string; token: string; expiresAt: number; viewPort: number }>
  >();

  /** Optional Daytona snapshot name for new bot computers; unset = platform default image. */
  private readonly snapshotName: string | undefined;
  private readonly target: string | undefined;
  private readonly machines: UnreferencedMachineRecords | undefined;

  constructor(config: ProviderConfig, client: DaytonaSandboxSdk) {
    super();
    this.snapshotName =
      config.snapshot?.trim() || process.env.DAYTONA_SNAPSHOT?.trim() || undefined;
    this.target = config.target?.trim() || undefined;
    this.client = client;
    this.machines = config.unreferencedMachines;
  }

  describe() {
    return describeGraphicalSandbox("daytona");
  }

  async provision(
    request: {
      botId: string;
      homePath: string;
      providerRef?: string;
      providerKind?: ComputerRef["kind"];
    },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    context.signal.throwIfAborted();
    if (request.providerRef && request.providerKind === "daytona") {
      try {
        const { sandbox, started } = await withAbort(
          this.connect(request.providerRef, true),
          context.signal,
        );
        return this.ref(sandbox, request.botId, false, started);
      } catch (error) {
        if (!isSandboxGoneError(error)) throw error;
      }
    }

    // The unique name lets a create that fails after Daytona accepted it find and delete the
    // sandbox: its idle timeout is disabled, so a leaked one bills until removed.
    const name = `rakazo-${randomUUID()}`;
    const { DISABLED } = await daytonaV2Sdk();
    const baseOptions: CreateSandboxFromSnapshotOptions = {
      name,
      ...(this.target ? { region: this.target } : {}),
      labels: { botId: request.botId, rakazo: "computer" },
      lifecyclePolicy: { idleExpirySeconds: DISABLED },
      waitSeconds: 120,
    };
    let sandbox: DaytonaSandbox;
    try {
      sandbox = this.snapshotName
        ? await this.client.createFromSnapshot(this.snapshotName, baseOptions)
        : await this.client.create({
            ...baseOptions,
            persistent: true,
            // A project's default could delete it. A snapshot may not be persistent, which
            // cannot pause, so there only the renewal below sets it.
            lifecyclePolicy: { ...baseOptions.lifecyclePolicy, onTimeout: "pause" },
            env: { VNC_RESOLUTION: "1280x800" },
          });
    } catch (error) {
      // Refused by Daytona, so nothing was created to delete; a delete would hit the same limit.
      const limited = await daytonaRateLimitError(error);
      if (limited) throw limited;
      await this.deleteAbandoned(name, request.botId);
      throw error;
    }
    const machine = { provider: "daytona", machineId: sandbox.id, homeKey: request.botId };
    await recordUnreferencedMachine(this.machines, machine);
    if (!context.signal.aborted) await renewDaytonaTimeLimit(sandbox);
    if (context.signal.aborted) {
      await this.deleteAbandoned(sandbox.id, request.botId);
      context.signal.throwIfAborted();
    }
    this.boxes.set(sandbox.id, sandbox);
    this.checkedAt.set(sandbox.id, Date.now());
    return this.ref(sandbox, request.botId, true, false);
  }

  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (computer.kind !== "daytona") return false;
    try {
      const sandbox = await withAbort(
        this.client.get(computer.providerRef || computer.id),
        context.signal,
      );
      if (sandbox.state === "stopping") {
        throw new SandboxUnavailableError({
          cause: new Error(`Daytona sandbox ${sandbox.id} has a stop in progress`),
        });
      }
      return sandbox.state === "started";
    } catch (error) {
      if (await isDaytonaSandboxMissing(error)) return false;
      throw (await daytonaRateLimitError(error)) ?? error;
    }
  }

  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    await this.prepareWorkspace(await withAbort(this.box(computer), context.signal));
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
    const sandbox = await this.box(computer);
    const root = await this.workspaceRoot(sandbox);
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
    const result = await sandbox.process.run(
      sandboxCommandArgv(request).map(shellQuote).join(" "),
      {
        cwd: request.outsideWorkspace
          ? "/tmp"
          : workspaceCwd(root, request.cwd, ["/home/user", "/home/daytona"]),
        env: request.env,
        executionTimeoutSeconds: timeoutSeconds,
        timeoutSeconds,
      },
    );
    if (context.signal.aborted) {
      yield* abortedCommandEvents();
      return;
    }
    if (result.reason === "timed_out") {
      yield* timedOutCommandEvents(timeoutMs, result);
      return;
    }
    if (result.stdout || result.stderr) {
      if (result.stdout) yield { type: "stdout", data: result.stdout };
      if (result.stderr) yield { type: "stderr", data: result.stderr };
    } else if (result.output) {
      yield { type: "stdout", data: result.output };
    }
    yield { type: "exit", code: result.exitCode ?? 1 };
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
    _context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const sandbox = await this.box(computer);
    const root = await this.workspaceRoot(sandbox);
    const relative = workspaceRelativePath(root, directory);
    const { items } = await sandbox.fs
      .list(workspacePath(root, relative))
      .catch(async (error: unknown) => {
        throw (await daytonaRateLimitError(error)) ?? error;
      });
    return items
      .map((entry) => ({
        path: normalizeWorkspacePath(relative ? `${relative}/${entry.name}` : entry.name),
        kind: entry.isDir ? ("dir" as const) : ("file" as const),
        size: entry.size,
        ...(!entry.isDir && isDaytonaExecutable(entry.permissions) ? { executable: true } : {}),
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    _context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<Uint8Array> {
    const sandbox = await this.box(computer);
    const target = workspacePath(await this.workspaceRoot(sandbox), filePath);
    if (options?.maxBytes !== undefined) {
      const info = await sandbox.fs.stat(target).catch(async (error: unknown) => {
        throw (await daytonaRateLimitError(error)) ?? error;
      });
      if (info.size > options.maxBytes) {
        throw new SandboxFileTooLargeError(options.maxBytes);
      }
    }
    const content = await sandbox.fs.readBytes(target).catch(async (error: unknown) => {
      throw (await daytonaRateLimitError(error)) ?? error;
    });
    return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  }

  async writeFile(computer: ComputerRef, file: PortableFile, _context: AdapterContext) {
    const sandbox = await this.box(computer);
    await this.writeFiles(sandbox, [file]);
  }

  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ): AsyncIterable<PortableFile> {
    const sandbox = await this.box(computer);
    await this.desktops.stopBrowsers(computer, context);
    yield* walkDaytonaWorkspace(sandbox, await this.workspaceRoot(sandbox), "", context, limits);
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<void> {
    const sandbox = await this.box(computer);
    await this.desktops.stopBrowsers(computer, context);
    await writePortableFilesInBatches(
      files,
      8,
      (batch) => this.writeFiles(sandbox, batch),
      context.signal,
    );
    // Browser profiles are imported without opening a shared browser.
  }

  async keepAlive(computer: ComputerRef): Promise<void> {
    const sandbox = await this.box(computer);
    await sandbox.resetIdleTimer();
    await renewDaytonaTimeLimit(sandbox);
  }

  async stop(
    computer: ComputerRef,
    context: AdapterContext,
    options?: { discardUnsaved?: boolean },
  ): Promise<void> {
    context.signal.throwIfAborted();
    const id = computer.providerRef || computer.id;
    const sandbox = await withAbort(this.findForTeardown(id), context.signal);
    if (!sandbox) {
      this.forget(id);
      return;
    }
    const hadPreviews = [...this.screenPreviews.keys()].some((key) => key.startsWith(`${id}:`));
    const revocations = hadPreviews ? this.revokeScreenPreviews(sandbox) : Promise.resolve();
    await withAbort(revocations, context.signal).finally(() => this.forget(id));
    context.signal.throwIfAborted();
    if (!options?.discardUnsaved) {
      await withAbort(sandbox.computerUse.stop(), context.signal).catch(() => undefined);
      context.signal.throwIfAborted();
    }
    await stopDaytonaSandbox(sandbox, context.signal);
  }

  async destroy(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    const id = computer.providerRef || computer.id;
    const sandbox = await this.findForTeardown(id);
    if (!sandbox) {
      this.forget(id);
      return;
    }
    const hadPreviews = [...this.screenPreviews.keys()].some((key) => key.startsWith(`${id}:`));
    if (hadPreviews) await this.revokeScreenPreviews(sandbox);
    this.forget(id);
    try {
      await sandbox.delete({ timeoutSeconds: 120 });
    } catch (error) {
      // Deletion is idempotent even when the sandbox disappears after lookup.
      if (!(await isDaytonaSandboxMissing(error))) {
        throw (await daytonaRateLimitError(error)) ?? error;
      }
    }
  }

  private ref(
    sandbox: DaytonaSandbox,
    botId: string,
    fresh: boolean,
    started: boolean,
  ): ComputerRef {
    return {
      id: sandbox.id,
      botId,
      kind: "daytona",
      providerRef: sandbox.id,
      fresh,
      ...(started ? { started: true } : {}),
    };
  }

  /**
   * Returns a running sandbox, starting it if needed. A cached handle is trusted for a minute,
   * or not at all with `revalidate`; after that Daytona is asked again, so a sandbox deleted or
   * stopped behind our back is noticed instead of failing every later call.
   */
  private async connect(
    id: string,
    revalidate = false,
  ): Promise<{ sandbox: DaytonaSandbox; started: boolean }> {
    const existing = this.boxes.get(id);
    if (
      existing &&
      !revalidate &&
      Date.now() - (this.checkedAt.get(id) ?? 0) < DAYTONA_HANDLE_PROBE_MS
    ) {
      return { sandbox: existing, started: false };
    }
    const pending = this.connections.get(id);
    if (pending) return pending;
    let connection!: Promise<{ sandbox: DaytonaSandbox; started: boolean }>;
    connection = (async () => {
      const sandbox = await this.client.get(id).catch(async (error: unknown) => {
        throw (await isDaytonaSandboxMissing(error)) ? daytonaSandboxGoneError(id, error) : error;
      });
      const started = await startDaytonaSandbox(sandbox);
      // For computers created with the default limit, or whose last renewal failed.
      if (!existing || started) await renewDaytonaTimeLimit(sandbox);
      if (this.connections.get(id) !== connection) {
        throw new Error("Daytona connection was invalidated during teardown");
      }
      this.boxes.set(id, sandbox);
      this.checkedAt.set(id, Date.now());
      return { sandbox, started };
    })()
      .catch(async (error: unknown) => {
        if (isSandboxGoneError(error) && this.connections.get(id) === connection) this.forget(id);
        throw (await daytonaRateLimitError(error)) ?? error;
      })
      .finally(() => {
        if (this.connections.get(id) === connection) this.connections.delete(id);
      });
    this.connections.set(id, connection);
    return connection;
  }

  private async box(computer: ComputerRef): Promise<DaytonaSandbox> {
    return (await this.connect(computer.providerRef || computer.id)).sandbox;
  }

  private async findForTeardown(id: string): Promise<DaytonaSandbox | undefined> {
    const existing = this.boxes.get(id);
    if (existing) return existing;
    try {
      return await this.client.get(id);
    } catch (error) {
      if (await isDaytonaSandboxMissing(error)) return undefined;
      throw (await daytonaRateLimitError(error)) ?? error;
    }
  }

  private deleteAbandoned(name: string, homeKey: string): Promise<void> {
    const machine = { provider: "daytona", machineId: name, homeKey };
    return deleteUnreferencedMachine(this.machines, machine, (_signal, timeoutMs) =>
      this.deleteNamed(name, timeoutMs),
    );
  }

  /** By id, or by the name a create was sent under. */
  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await withAbort(this.deleteNamed(machine.machineId, DAYTONA_DELETE_TIMEOUT_MS), signal);
  }

  private async deleteNamed(nameOrId: string, timeoutMs: number): Promise<void> {
    const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
    try {
      if (nameOrId.startsWith("rakazo-")) {
        const matches = await this.client.findByName(nameOrId);
        await Promise.all(
          matches.map(async (sandbox) => {
            try {
              await sandbox.delete({ timeoutSeconds });
            } catch (error) {
              if (!(await isDaytonaSandboxMissing(error))) throw error;
            }
          }),
        );
        return;
      }
      await (await this.client.get(nameOrId)).delete({ timeoutSeconds });
    } catch (error) {
      if (!(await isDaytonaSandboxMissing(error))) {
        throw (await daytonaRateLimitError(error)) ?? error;
      }
    }
  }

  private async userHomeDir(sandbox: DaytonaSandbox): Promise<string> {
    const cached = this.homeDirs.get(sandbox.id);
    if (cached) return cached;
    let home = sandbox.user
      ? sandbox.user === "root"
        ? "/root"
        : `/home/${sandbox.user}`
      : undefined;
    if (!home) {
      const result = await bestEffort(
        "daytona.home_dir",
        sandbox.process.run('printf %s "$HOME"', {
          executionTimeoutSeconds: 15,
          timeoutSeconds: 15,
        }),
      );
      const probed = result?.exitCode === 0 ? result.output.trim() : "";
      home = probed || "/home/daytona";
    }
    if (this.boxes.get(sandbox.id) === sandbox) this.homeDirs.set(sandbox.id, home);
    return home;
  }

  private async workspaceRoot(sandbox: DaytonaSandbox): Promise<string> {
    const cached = this.workspaceRoots.get(sandbox.id);
    if (cached) return cached;
    const home = await this.userHomeDir(sandbox);
    const root = path.posix.join(home, "rakazo-home");
    if (this.boxes.get(sandbox.id) === sandbox) this.workspaceRoots.set(sandbox.id, root);
    return root;
  }

  private async prepareWorkspace(sandbox: DaytonaSandbox): Promise<void> {
    return this.preparations.prepare(sandbox.id, async () => {
      const root = await this.workspaceRoot(sandbox);
      const result = await sandbox.process.run(`mkdir -p -- ${shellQuote(root)}`);
      if ((result.exitCode ?? 1) !== 0) {
        throw new Error(result.output || "could not create Daytona workspace");
      }
      const runtime = await sandbox.process.run(`bash -c ${shellQuote(PREPARE_LINUX_DESKTOP)}`, {
        executionTimeoutSeconds: 300,
        timeoutSeconds: 300,
      });
      if ((runtime.exitCode ?? 1) !== 0) {
        const output = runtime.output?.trim().split("\n").at(-1)?.slice(0, 300);
        throw new Error("could not prepare computer desktop tools", {
          cause: new Error(
            output ? `exit ${runtime.exitCode}: ${output}` : `exit ${runtime.exitCode}`,
          ),
        });
      }
      const pageBrowser = await sandbox.process
        .run(`bash -c ${shellQuote(installPageBrowserCommand())}`, {
          executionTimeoutSeconds: 120,
          timeoutSeconds: 120,
        })
        .catch(() => ({ exitCode: 1 }));
      if ((pageBrowser.exitCode ?? 1) !== 0)
        getLogger().warn("sandbox.page_browser", {
          provider: "daytona",
          outcome: "install_failed",
        });
    });
  }

  private async writeFiles(sandbox: DaytonaSandbox, files: readonly PortableFile[]): Promise<void> {
    if (!files.length) return;
    const root = await this.workspaceRoot(sandbox);
    const directories = new Set(
      files.map((file) => path.posix.dirname(workspacePath(root, file.path))),
    );
    const mkdir = await sandbox.process.run(
      `mkdir -p -- ${[...directories].map(shellQuote).join(" ")}`,
    );
    if ((mkdir.exitCode ?? 1) !== 0)
      throw new Error(mkdir.output || "could not create file directories");
    await Promise.all(
      files.map(async (file) => {
        await sandbox.fs
          .writeBytes(
            workspacePath(root, file.path),
            Buffer.from(file.content.buffer, file.content.byteOffset, file.content.byteLength),
          )
          .catch(async (error: unknown) => {
            throw (await daytonaRateLimitError(error)) ?? error;
          });
      }),
    );
    const executable = files
      .filter((file) => file.executable)
      .map((file) => shellQuote(workspacePath(root, file.path)));
    if (executable.length) {
      const chmod = await sandbox.process.run(`chmod 700 -- ${executable.join(" ")}`);
      if ((chmod.exitCode ?? 1) !== 0)
        throw new Error(chmod.output || "could not mark files executable");
    }
  }

  private async screenPreview(sandbox: DaytonaSandbox, screenKey: string, viewPort: number) {
    const previewKey = `${sandbox.id}:${screenKey}:${viewPort}`;
    const cached = this.screenPreviews.get(previewKey);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached;
    const pending = this.screenPreviewStarts.get(previewKey);
    if (pending) return pending;
    let start!: Promise<{
      url: string;
      token: string;
      expiresAt: number;
      viewPort: number;
    }>;
    start = sandbox.ports
      .signedPreviewLink(viewPort, { expiresInSeconds: DAYTONA_SCREEN_TTL_SECONDS })
      .then(async (preview) => {
        const cachedPreview = {
          url: preview.url,
          token: preview.token,
          expiresAt: Date.now() + DAYTONA_SCREEN_TTL_SECONDS * 1_000,
          viewPort,
        };
        if (this.screenPreviewStarts.get(previewKey) !== start) {
          await sandbox.ports.expireSignedPreviewLinks().catch(() => undefined);
          throw new Error("Daytona screen preview was invalidated during teardown");
        }
        this.screenPreviews.set(previewKey, cachedPreview);
        return cachedPreview;
      })
      .finally(() => {
        if (this.screenPreviewStarts.get(previewKey) === start) {
          this.screenPreviewStarts.delete(previewKey);
        }
      });
    this.screenPreviewStarts.set(previewKey, start);
    return start;
  }

  private async revokeScreenPreviews(sandbox: DaytonaSandbox): Promise<void> {
    await sandbox.ports.expireSignedPreviewLinks().catch(() => undefined);
  }

  private forget(id: string): void {
    this.boxes.delete(id);
    this.checkedAt.delete(id);
    this.connections.delete(id);
    this.homeDirs.delete(id);
    this.workspaceRoots.delete(id);
    this.preparations.forget(id);
    for (const key of [...this.screenPreviews.keys()]) {
      if (key.startsWith(`${id}:`)) this.screenPreviews.delete(key);
    }
    for (const key of [...this.screenPreviewStarts.keys()]) {
      if (key.startsWith(`${id}:`)) this.screenPreviewStarts.delete(key);
    }
  }
}

export async function createDaytonaSandboxProvider(
  config: Pick<DaytonaConfig, "apiKey"> & ProviderConfig & { apiKey: string },
): Promise<DaytonaSandboxProvider> {
  const { Daytona } = await daytonaSdk();
  return new DaytonaSandboxProvider(config, new Daytona({ apiKey: config.apiKey }).v2);
}

/** Only for calls that address the sandbox itself: get, refresh and delete. */
async function isDaytonaSandboxMissing(error: unknown): Promise<boolean> {
  const { GoneError, NotFoundError } = await daytonaV2Sdk();
  if (error instanceof NotFoundError || error instanceof GoneError) return true;
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return status === 404 || status === 410;
}

/** Named so the shared isSandboxGoneError recognizes it and the computer is replaced. */
function daytonaSandboxGoneError(id: string, cause?: unknown): Error {
  return sandboxNotFoundError(`Daytona sandbox ${id} is gone`, { cause });
}

async function refreshDaytonaSandbox(sandbox: DaytonaSandbox): Promise<void> {
  try {
    await sandbox.refreshData();
  } catch (error) {
    throw (await isDaytonaSandboxMissing(error))
      ? daytonaSandboxGoneError(sandbox.id, error)
      : error;
  }
}

/**
 * Best effort, and set after create rather than in it: Daytona refuses a limit above an
 * organization's own cap, which must not stop a computer from being created or started. When
 * every longer one is refused, the limit it already has is counted from now again. Only a
 * persistent sandbox can pause, so another keeps what it does at the limit.
 */
async function renewDaytonaTimeLimit(sandbox: DaytonaSandbox): Promise<void> {
  const limits = [...DAYTONA_TIME_LIMITS_SECONDS, sandbox.lifecyclePolicy?.timeoutSeconds];
  for (const timeoutSeconds of limits) {
    const policy =
      sandbox.persistent === false
        ? { timeoutSeconds }
        : ({ timeoutSeconds, onTimeout: "pause" } as const);
    if (await bestEffort("daytona.time_limit", sandbox.updateLifecyclePolicy(policy))) return;
  }
}

/**
 * Drives a sandbox to started from whatever state Daytona reports, and returns whether it was
 * not running before. Throws the gone error when Daytona can no longer run it.
 */
async function startDaytonaSandbox(sandbox: DaytonaSandbox): Promise<boolean> {
  const {
    BadRequestError,
    ConflictError,
    GoneError,
    NotFoundError,
    RequestTimeoutError,
    SandboxTerminalStateError,
  } = await daytonaV2Sdk();
  const ready = () => sandbox.state === "started";
  const wasRunning = ready();
  const begun = Date.now();
  const deadline = begun + DAYTONA_START_TIMEOUT_MS;
  const seconds = () => Math.max(1, Math.ceil((deadline - Date.now()) / 1_000));
  for (;;) {
    const state: SandboxState = sandbox.state ?? "unknown";
    try {
      switch (state) {
        case "started":
          if (ready()) return !wasRunning;
          break;
        case "stopped":
          await sandbox.start({ timeoutSeconds: seconds() });
          break;
        case "paused":
          await sandbox.resume({ timeoutSeconds: seconds() });
          break;
        case "error":
        case "destroyed":
        case "destroying":
          throw daytonaSandboxGoneError(sandbox.id);
        case "queued":
        case "creating":
        case "starting":
          await sandbox.wait({ until: "started", timeoutSeconds: seconds() });
          break;
        // Let these settle, then act on the state they land in.
        case "stopping":
        case "pausing":
        case "unknown":
          break;
        default: {
          const unexpected: never = state;
          throw new Error(`unexpected Daytona sandbox state ${String(unexpected)}`);
        }
      }
    } catch (error) {
      if (error instanceof GoneError) throw daytonaSandboxGoneError(sandbox.id, error);
      if (error instanceof SandboxTerminalStateError) {
        throw daytonaSandboxGoneError(sandbox.id, error);
      }
      // A 400 usually means our cached state was stale, and a 404 can name something other
      // than the sandbox, such as its region. Act on the real state, or fail if it is unchanged.
      if (error instanceof BadRequestError || error instanceof NotFoundError) {
        await refreshDaytonaSandbox(sandbox);
        if (sandbox.state === state) throw error;
        continue;
      }
      // 409 means another state change is in progress, and a status-less error means a wait
      // saw the sandbox fail. Either way, re-read the state and act on it.
      if (!(error instanceof ConflictError) && !(await isFailedDaytonaTransition(error))) {
        throw error;
      }
    }
    if (ready()) return !wasRunning;
    if (Date.now() >= deadline) {
      throw new RequestTimeoutError(`Daytona sandbox ${sandbox.id} is still ${sandbox.state}`);
    }
    await abortableDelay(DAYTONA_POLL_MS);
    await refreshDaytonaSandbox(sandbox);
  }
}

/**
 * Drives a sandbox to a state that no longer runs it. Already stopped, errored and deleted
 * sandboxes have nothing to stop, so teardown succeeds instead of failing every retry.
 */
async function stopDaytonaSandbox(sandbox: DaytonaSandbox, signal: AbortSignal): Promise<void> {
  const {
    BadRequestError,
    ConflictError,
    GoneError,
    NotFoundError,
    RequestTimeoutError,
    SandboxTerminalStateError,
  } = await daytonaV2Sdk();
  const deadline = Date.now() + DAYTONA_STOP_TIMEOUT_MS;
  const seconds = () => Math.max(1, Math.ceil((deadline - Date.now()) / 1_000));
  try {
    for (;;) {
      signal.throwIfAborted();
      const state: SandboxState = sandbox.state ?? "unknown";
      try {
        switch (state) {
          case "stopped":
          case "error":
          case "destroyed":
          case "destroying":
            return;
          case "started":
          case "paused":
            await sandbox.stop({ timeoutSeconds: seconds() });
            continue;
          case "stopping":
          case "queued":
          case "creating":
          case "starting":
          case "pausing":
          case "unknown":
            break;
          default: {
            const unexpected: never = state;
            throw new Error(`unexpected Daytona sandbox state ${String(unexpected)}`);
          }
        }
      } catch (error) {
        if (error instanceof GoneError || error instanceof SandboxTerminalStateError) return;
        // Stale cached state, or a 404 that may name something other than the sandbox.
        if (error instanceof BadRequestError || error instanceof NotFoundError) {
          await withAbort(refreshDaytonaSandbox(sandbox), signal);
          if (sandbox.state === state) throw error;
          continue;
        }
        // 409 or a wait that saw the sandbox fail: re-read the state and act on it.
        if (!(error instanceof ConflictError) && !(await isFailedDaytonaTransition(error))) {
          throw error;
        }
      }
      if (Date.now() >= deadline) {
        throw new RequestTimeoutError(`Daytona sandbox ${sandbox.id} is still ${sandbox.state}`);
      }
      await abortableDelay(DAYTONA_POLL_MS, signal);
      signal.throwIfAborted();
      await withAbort(refreshDaytonaSandbox(sandbox), signal);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (isSandboxGoneError(error)) return;
    throw (await daytonaRateLimitError(error)) ?? error;
  }
}

async function isFailedDaytonaTransition(error: unknown): Promise<boolean> {
  const { ClientTimeoutError, DaytonaError, RequestTimeoutError } = await daytonaV2Sdk();
  return (
    error instanceof DaytonaError &&
    error.statusCode === undefined &&
    !(error instanceof RequestTimeoutError) &&
    !(error instanceof ClientTimeoutError)
  );
}
