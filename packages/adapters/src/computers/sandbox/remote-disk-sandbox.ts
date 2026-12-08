import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerInput,
  ComputerRef,
  ControlLeaseRef,
  PortableFile,
  ProcessEvent,
  SandboxProvider,
  ScreenRequest,
  WorkspaceDirectoryRequest,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { quiesceBrowserProfilesCommand, shellQuote } from "@rakazo/core/node/desktop-runtime";
import { bestEffort } from "@rakazo/logging";
import type { RemoteDiskAgentHomeStore } from "../../storage/home-remote-disk.js";
import { cancelComputerRunWork, probeBackgroundWork, providerKeepsHome } from "../computer-idle.js";
import { manageComputerWorkspaceDirectories } from "../computer-workspace.js";
import { isSandboxGoneError } from "./sandbox-errors.js";
import { sandboxKindCapabilities } from "./sandbox-kind-capabilities.js";

const MOUNT_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 15_000;
const UNMOUNT_TIMEOUT_MS = 90_000;
const CLEANUP_TIMEOUT_MS = 30_000;

/**
 * Checks whether the current working directory (the sandbox's workspace root) is already an active
 * mount point so reconnects to a running VM skip remounting and keep the existing mount token.
 */
const CHECK_WORKSPACE_MOUNTED = [
  'workspace="$(pwd -P)"',
  "if command -v mountpoint >/dev/null 2>&1; then",
  '  mountpoint -q "$workspace"',
  "else",
  "  awk -v p=\"$workspace\" '$2 == p { found=1 } END { exit(found ? 0 : 1) }' /proc/mounts",
  "fi",
].join("\n");

/**
 * Runs a mount/unmount script from `/` after capturing the sandbox's workspace path from `pwd -P`,
 * so the shell's own working directory never holds the mountpoint open with `EBUSY`.
 */
const RUN_FROM_ROOT_FOR_WORKSPACE = [
  'workspace="$(pwd -P)"',
  'script="$1"',
  "cd /",
  'exec bash -eu -c "$script" bash "$workspace"',
].join("\n");

const PROFILES_PLACEHOLDER = "RAKAZO_REMOTE_DISK_BROWSER_PROFILES";

/**
 * Quiesces Chromium browser profiles inside the workspace before unmounting so SQLite databases
 * flush cleanly and no browser process keeps the mountpoint busy.
 */
const QUIESCE_WORKSPACE_BROWSERS_AND_UNMOUNT = [
  'workspace="$(pwd -P)"',
  'script="$1"',
  "cd /",
  `workspace="$workspace" bash -c ${shellQuote(
    quiesceBrowserProfilesCommand({
      homeDir: "/tmp",
      workspaceDir: "/tmp",
      browserProfilesDir: PROFILES_PLACEHOLDER,
      displayStart: 20,
      portStart: 6100,
    }).replaceAll(shellQuote(PROFILES_PLACEHOLDER), '"$workspace/.browser-profiles"'),
  )} >/dev/null 2>&1 || true`,
  'exec bash -eu -c "$script" bash "$workspace"',
].join("\n");

/**
 * Provider-neutral `SandboxProvider` decorator that mounts a `RemoteDiskAgentHomeStore` disk into
 * any FUSE-capable Linux sandbox (`remoteDiskMount: "in-guest"`), flushes and unmounts cleanly on
 * stop/destroy, revokes per-session disk tokens, and serves stopped-computer file reads directly
 * from the remote disk for every sandbox provider.
 */
export class RemoteDiskSandbox implements SandboxProvider {
  readonly pageBrowser?: SandboxProvider["pageBrowser"];
  readonly connectTerminal?: SandboxProvider["connectTerminal"];
  readonly isRunning?: SandboxProvider["isRunning"];
  readonly isStopped?: SandboxProvider["isStopped"];
  readonly deleteMachine?: SandboxProvider["deleteMachine"];

  constructor(
    private readonly inner: SandboxProvider,
    private readonly home: RemoteDiskAgentHomeStore,
  ) {
    if (inner.pageBrowser) {
      this.pageBrowser = (computer, request, context) =>
        inner.pageBrowser!(computer, request, context);
    }
    if (inner.connectTerminal) {
      this.connectTerminal = (computer, request, context) =>
        inner.connectTerminal!(computer, request, context);
    }
    if (inner.isRunning) {
      this.isRunning = (computer, context) => inner.isRunning!(computer, context);
    }
    if (inner.isStopped) {
      this.isStopped = (computer, context) => inner.isStopped!(computer, context);
    }
    if (inner.deleteMachine) {
      this.deleteMachine = (machine, signal) => inner.deleteMachine!(machine, signal);
    }
  }

  describe() {
    return this.inner.describe();
  }

  ownsReference(computer: Pick<ComputerRef, "kind" | "providerRef">) {
    return this.inner.ownsReference?.(computer) ?? true;
  }

  billsWhileRunning(computer: Pick<ComputerRef, "kind">) {
    return this.inner.billsWhileRunning?.(computer) ?? false;
  }

  keepsHome(computer: ComputerRef) {
    return providerKeepsHome(this.inner, computer);
  }

  provision(request: Parameters<SandboxProvider["provision"]>[0], context: AdapterContext) {
    return this.inner.provision(request, context);
  }

  provisionKind(homeKey?: string) {
    return this.inner.provisionKind
      ? this.inner.provisionKind(homeKey)
      : Promise.resolve(this.inner.describe().id);
  }

  ownConnection(homeKey: string) {
    return this.inner.ownConnection?.(homeKey) ?? Promise.resolve(false);
  }

  async hasMountedHome(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (canMountInGuest(computer.kind)) {
      const record = await this.home.loadDisk(computer.botId);
      return record !== undefined;
    }
    return this.inner.hasMountedHome?.(computer, context) ?? false;
  }

  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    await this.inner.prepare(computer, context);
    if (!canMountInGuest(computer.kind)) return;

    const existing = await this.home.loadDisk(computer.botId);
    if (existing && (await this.isMounted(computer, context))) return;

    const diskId = existing?.diskId ?? (await this.home.ensureDisk(computer.botId, context));
    const sessionId = `${computer.kind}-${computer.providerRef || randomUUID().slice(0, 8)}`;
    const mount = await this.home.issueMount(computer.botId, diskId, sessionId, context);

    try {
      const result = await this.runScript(
        computer,
        RUN_FROM_ROOT_FOR_WORKSPACE,
        [mount.mountScript],
        mount.env,
        MOUNT_TIMEOUT_MS,
        context,
      );
      if (result.exitCode !== 0) {
        throw new Error(
          result.stderr.trim() || `remote disk mount failed (exit ${result.exitCode})`,
        );
      }
    } catch (error) {
      await bestEffort(
        "revoke remote disk mount token after failed mount",
        this.home.revokeActiveMountToken(
          computer.botId,
          { ...context, signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) },
          mount.tokenId,
        ),
      );
      throw error;
    }
  }

  execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    return this.inner.execute(computer, request, context);
  }

  workspaceDirectories(
    computer: ComputerRef,
    request: WorkspaceDirectoryRequest,
    context: AdapterContext,
  ) {
    return manageComputerWorkspaceDirectories(this.inner, computer, request, context);
  }

  environment(computer: ComputerRef, context: AdapterContext) {
    return this.inner.environment?.(computer, context) ?? Promise.resolve(undefined);
  }

  cancelRunWork(computer: ComputerRef, computerId: string, runId: string, context: AdapterContext) {
    return cancelComputerRunWork(this.inner, computer, computerId, runId, context);
  }

  inspectBackgroundWork(computer: ComputerRef, markerId: string, context: AdapterContext) {
    return probeBackgroundWork(this.inner, computer, markerId, context);
  }

  connectScreen(computer: ComputerRef, request: ScreenRequest, context: AdapterContext) {
    return this.inner.connectScreen(computer, request, context);
  }

  setScreenControl(
    computer: ComputerRef,
    interactive: boolean,
    context: AdapterContext,
    controlToken?: string,
  ) {
    return (
      this.inner.setScreenControl?.(computer, interactive, context, controlToken) ??
      Promise.resolve()
    );
  }

  sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    lease: ControlLeaseRef,
    context: AdapterContext,
  ) {
    return this.inner.sendInput(computer, input, lease, context);
  }

  observe(computer: ComputerRef, context: AdapterContext) {
    return this.inner.observe(computer, context);
  }

  act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    return this.inner.act(computer, request, context);
  }

  listFiles(computer: ComputerRef, dirPath: string, context: AdapterContext) {
    return this.inner.listFiles(computer, dirPath, context);
  }

  readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    return this.inner.readFile(computer, filePath, context, options);
  }

  async readStoppedFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options: { maxBytes: number; savedAt?: Date },
  ): Promise<Uint8Array | undefined> {
    const direct = await this.home.readStoppedFile(computer.botId, filePath, context, {
      maxBytes: options.maxBytes,
    });
    if (direct !== undefined) return direct;
    return this.inner.readStoppedFile?.(computer, filePath, context, options);
  }

  writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    return this.inner.writeFile(computer, file, context);
  }

  exportWorkspace(computer: ComputerRef, context: AdapterContext, limits?: WorkspaceExportLimits) {
    return this.inner.exportWorkspace(computer, context, limits);
  }

  importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ) {
    return this.inner.importWorkspace(computer, files, context);
  }

  snapshot(computer: ComputerRef, context: AdapterContext) {
    return this.inner.snapshot(computer, context);
  }

  keepAlive(computer: ComputerRef) {
    return this.inner.keepAlive?.(computer) ?? Promise.resolve();
  }

  releaseScreen(computer: ComputerRef, context: AdapterContext) {
    return this.inner.releaseScreen?.(computer, context) ?? Promise.resolve();
  }

  async stop(
    computer: ComputerRef,
    context: AdapterContext,
    options?: { discardUnsaved?: boolean },
  ): Promise<void> {
    if (canMountInGuest(computer.kind) && !options?.discardUnsaved) {
      await this.unmountWorkspace(computer, context, false);
    }
    try {
      await this.inner.stop(computer, context, options);
    } finally {
      if (canMountInGuest(computer.kind)) {
        await bestEffort(
          "revoke remote disk mount token on stop",
          this.home.revokeActiveMountToken(computer.botId, {
            ...context,
            signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
          }),
        );
      }
    }
  }

  async destroy(computer: ComputerRef, context: AdapterContext): Promise<void> {
    if (canMountInGuest(computer.kind)) {
      await bestEffort(
        "unmount remote disk before destroy",
        this.unmountWorkspace(
          computer,
          { ...context, signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) },
          true,
        ),
      );
    }
    try {
      await this.inner.destroy(computer, context);
    } finally {
      if (canMountInGuest(computer.kind)) {
        await bestEffort(
          "revoke remote disk mount token on destroy",
          this.home.revokeActiveMountToken(computer.botId, {
            ...context,
            signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
          }),
        );
      }
    }
  }

  private async isMounted(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    try {
      const result = await this.runScript(
        computer,
        CHECK_WORKSPACE_MOUNTED,
        [],
        undefined,
        PROBE_TIMEOUT_MS,
        context,
      );
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  private async unmountWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    ignoreErrors: boolean,
  ): Promise<void> {
    const unmountScript = this.home.diskProvider.unmountScript();
    try {
      const result = await this.runScript(
        computer,
        QUIESCE_WORKSPACE_BROWSERS_AND_UNMOUNT,
        [unmountScript],
        undefined,
        UNMOUNT_TIMEOUT_MS,
        context,
      );
      if (result.exitCode !== 0 && !ignoreErrors) {
        throw new Error(
          result.stderr.trim() || `remote disk unmount failed (exit ${result.exitCode})`,
        );
      }
    } catch (error) {
      if (ignoreErrors || isSandboxGoneError(error)) return;
      throw error;
    }
  }

  private async runScript(
    computer: ComputerRef,
    script: string,
    args: string[],
    env: Record<string, string> | undefined,
    timeoutMs: number,
    context: AdapterContext,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    let exitCode = 1;
    let stdout = "";
    let stderr = "";
    for await (const event of this.inner.execute(
      computer,
      {
        argv: ["bash", "-eu", "-c", script, "bash", ...args],
        cwd: ".",
        ...(env ? { env } : {}),
        timeoutMs,
      },
      context,
    )) {
      if (event.type === "stdout") stdout += event.data;
      else if (event.type === "stderr") stderr += event.data;
      else if (event.type === "exit") exitCode = event.code;
    }
    return { exitCode, stdout, stderr };
  }
}

function canMountInGuest(kind: string): boolean {
  return sandboxKindCapabilities(kind).remoteDiskMount === "in-guest";
}
