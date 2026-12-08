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
 * Checks whether the sandbox's workspace root is currently mounted via a FUSE/remote disk
 * (not an arbitrary local filesystem) by inspecting `/proc/mounts`.
 */
const CHECK_WORKSPACE_MOUNTED = [
  'workspace="$(pwd -P)"',
  "awk -v p=\"$workspace\" '$2 == p && ($3 ~ /^fuse/ || $1 ~ /archil/) { found=1 } END { exit(found ? 0 : 1) }' /proc/mounts",
].join("\n");

/**
 * Checks whether an unmounted workspace already has live files (for example when remote disks are
 * enabled on an already-running VM) so we do not shadow unsaved guest-local files with a mount.
 */
const CHECK_WORKSPACE_HAS_FILES = [
  'workspace="$(pwd -P)"',
  'find "$workspace" -mindepth 1 -maxdepth 1 -print -quit | grep -q .',
].join("\n");

/**
 * Preflights the guest sandbox before minting a disk-scoped mount token: confirms `/dev/fuse`
 * and the remote disk CLI are present so failed environments never mint unnecessary credentials.
 */
const PREFLIGHT_IN_GUEST_MOUNT = [
  'export PATH="$PATH:/usr/local/bin:$HOME/.local/bin"',
  '[ -e /dev/fuse ] || { echo "Remote disk mount requires /dev/fuse in this sandbox" >&2; exit 1; }',
  'command -v archil >/dev/null 2>&1 || { echo "archil CLI must be pre-installed in the sandbox image" >&2; exit 1; }',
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
 * Stops lingering non-init processes holding open file descriptors or cwd inside `$workspace`
 * after Chromium has been cleanly quiesced, so stray background commands cannot block unmount.
 */
const RELEASE_WORKSPACE_HOLDERS_PY = [
  "import os, signal, sys, time",
  'ws = os.path.realpath(sys.argv[1]).rstrip("/")',
  "me = os.getpid()",
  "ppid = os.getppid()",
  "def holders():",
  "    found = set()",
  '    for name in os.listdir("/proc"):',
  "        if not name.isdigit(): continue",
  "        pid = int(name)",
  "        if pid in (1, me, ppid): continue",
  "        try:",
  '            cwd = os.path.realpath(f"/proc/{pid}/cwd")',
  '            if cwd == ws or cwd.startswith(ws + "/"):',
  "                found.add(pid); continue",
  '            for fd in os.listdir(f"/proc/{pid}/fd"):',
  '                target = os.readlink(f"/proc/{pid}/fd/{fd}")',
  '                if target == ws or target.startswith(ws + "/"):',
  "                    found.add(pid); break",
  "        except OSError:",
  "            pass",
  "    return found",
  "pids = holders()",
  "for pid in pids:",
  "    try: os.kill(pid, signal.SIGTERM)",
  "    except OSError: pass",
  "if pids:",
  "    for _ in range(10):",
  "        if not holders(): break",
  "        time.sleep(0.2)",
  "    for pid in holders():",
  "        try: os.kill(pid, signal.SIGKILL)",
  "        except OSError: pass",
].join("\n");

/**
 * Quiesces Chromium profiles, terminates any stray workspace holders, and runs the provider's
 * clean unmount script from `/` so writes flush and delegations check in cleanly.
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
  `if command -v python3 >/dev/null 2>&1; then python3 -c ${shellQuote(RELEASE_WORKSPACE_HOLDERS_PY)} "$workspace" >/dev/null 2>&1 || true; fi`,
  'exec bash -eu -c "$script" bash "$workspace"',
].join("\n");

/**
 * Provider-neutral `SandboxProvider` decorator that mounts a `RemoteDiskAgentHomeStore` disk into
 * any FUSE-capable Linux sandbox (`remoteDiskMount: "in-guest"`), flushes and unmounts cleanly on
 * stop/destroy, revokes per-session disk tokens, and serves stopped-computer file reads directly
 * from the remote disk for every sandbox provider.
 */
export class RemoteDiskSandbox implements SandboxProvider {
  readonly ownsReference?: SandboxProvider["ownsReference"];
  readonly pageBrowser?: SandboxProvider["pageBrowser"];
  readonly connectTerminal?: SandboxProvider["connectTerminal"];
  readonly isRunning?: SandboxProvider["isRunning"];
  readonly isStopped?: SandboxProvider["isStopped"];
  readonly deleteMachine?: SandboxProvider["deleteMachine"];

  constructor(
    private readonly inner: SandboxProvider,
    private readonly home: RemoteDiskAgentHomeStore,
  ) {
    // Only expose ownsReference when inner defines it, so ConfiguredSandbox falls back to its
    // recorded ownConnection check for providers like Boat.
    if (inner.ownsReference) {
      this.ownsReference = (computer) => inner.ownsReference!(computer);
    }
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
      if (!record?.mountTokenId) return false;
      return this.isMounted(computer, context);
    }
    return this.inner.hasMountedHome?.(computer, context) ?? false;
  }

  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    await this.inner.prepare(computer, context);
    if (!canMountInGuest(computer.kind)) return;

    const existing = await this.home.loadDisk(computer.botId);
    const alreadyMounted = await this.isMounted(computer, context);

    // Only reuse an existing mount when this computer also has an active tracked mount token.
    if (existing?.mountTokenId && alreadyMounted) return;

    // Do not shadow live guest-local files if remote disks were turned on while a VM was already
    // running with unsaved work: let its next checkpoint commit those files into the new disk.
    if (!existing && computer.fresh !== true && !alreadyMounted) {
      if (await this.workspaceHasFiles(computer, context)) return;
    }

    // If a stale mount survived without a tracked token (e.g. VM paused without unmounting),
    // detach it cleanly before mounting with a fresh per-session credential.
    if (alreadyMounted) {
      await this.unmountWorkspace(computer, context, true);
    }

    await this.mountDisk(computer, existing?.diskId, context);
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
    // Once a computer has an attached remote disk, that disk is authoritative: never fall back
    // to a stale provider snapshot where deleted files could reappear.
    const record = await this.home.loadDisk(computer.botId);
    if (record) {
      return this.home.readStoppedFile(computer.botId, filePath, context, {
        maxBytes: options.maxBytes,
      });
    }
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
    const inGuest = canMountInGuest(computer.kind);
    const record = inGuest ? await this.home.loadDisk(computer.botId) : undefined;
    let unmounted = false;

    if (inGuest && record && !options?.discardUnsaved) {
      // Never run unmount commands against an already-stopped/sleeping VM (which could wake it).
      const awake = await this.isSandboxAwake(computer, context);
      if (awake) {
        await this.unmountWorkspace(computer, context, false);
        unmounted = true;
      }
    }

    try {
      await this.inner.stop(computer, context, options);
    } catch (error) {
      // If the provider refused stop while the VM stays running, restore the mount so later
      // commands never observe an unmounted underlying workspace.
      if (unmounted && record) {
        await bestEffort(
          "remount remote disk after refused stop",
          this.mountDisk(computer, record.diskId, {
            ...context,
            signal: AbortSignal.timeout(MOUNT_TIMEOUT_MS),
          }),
        );
      }
      throw error;
    }

    if (inGuest) {
      await bestEffort(
        "revoke remote disk mount token on stop",
        this.home.revokeActiveMountToken(computer.botId, {
          ...context,
          signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
        }),
      );
    }
  }

  async destroy(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const inGuest = canMountInGuest(computer.kind);
    if (inGuest && (await this.isSandboxAwake(computer, context))) {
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
      if (inGuest) {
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

  private async mountDisk(
    computer: ComputerRef,
    knownDiskId: string | undefined,
    context: AdapterContext,
  ): Promise<void> {
    // Verify FUSE and CLI availability before creating a disk or minting a mount token.
    const preflight = await this.runScript(
      computer,
      PREFLIGHT_IN_GUEST_MOUNT,
      [],
      undefined,
      PROBE_TIMEOUT_MS,
      context,
    );
    if (preflight.exitCode !== 0) {
      throw new Error(
        preflight.stderr.trim() || `remote disk preflight failed (exit ${preflight.exitCode})`,
      );
    }

    const diskId = knownDiskId ?? (await this.home.ensureDisk(computer.botId, context));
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

  private async isSandboxAwake(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (this.inner.isStopped) {
      try {
        if (await this.inner.isStopped(computer, context)) return false;
      } catch {
        // Fall through to isRunning or assume awake so a live VM still flushes.
      }
    }
    if (this.inner.isRunning) {
      try {
        return await this.inner.isRunning(computer, context);
      } catch {
        return true;
      }
    }
    return true;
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

  private async workspaceHasFiles(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<boolean> {
    try {
      const result = await this.runScript(
        computer,
        CHECK_WORKSPACE_HAS_FILES,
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
