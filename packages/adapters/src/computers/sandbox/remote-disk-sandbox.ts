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
  SandboxDestroyOptions,
  SandboxProvider,
  SandboxStopOptions,
  SandboxStopResult,
  ScreenRequest,
  WorkspaceDirectoryRequest,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { quiesceBrowserProfilesCommand, shellQuote } from "@rakazo/core/node/desktop-runtime";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { RemoteDiskAgentHomeStore } from "../../storage/home-remote-disk.js";
import { cancelComputerRunWork, probeBackgroundWork, providerKeepsHome } from "../computer-idle.js";
import { manageComputerWorkspaceDirectories } from "../computer-workspace.js";
import {
  isSandboxGoneError,
  isSandboxPausedError,
  isSandboxUnsafeStopError,
} from "./sandbox-errors.js";
import { sandboxKindCapabilities } from "./sandbox-kind-capabilities.js";

const MOUNT_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 15_000;
const UNMOUNT_TIMEOUT_MS = 90_000;
const CLEANUP_TIMEOUT_MS = 30_000;

/**
 * Checks whether an unmounted workspace already holds real user files (ignoring empty directories
 * such as `.browser-profiles` created by provider `prepare`) so we do not shadow unsaved
 * guest-local files while still mounting cleanly when a VM resumes after a clean unmount.
 */
const CHECK_WORKSPACE_HAS_FILES = [
  'workspace="$(pwd -P)"',
  'find "$workspace" -mindepth 1 -not -path "$workspace/.browser-profiles" -not -path "$workspace/.browser-profiles/*" -type f -print -quit | grep -q .',
].join("\n");

const RESOLVE_WORKSPACE_PATH = "pwd -P";

/**
 * Fallback used only when `cwd: "."` fails (e.g., a crashed FUSE daemon returning ENOTCONN on
 * `chdir`), locating any FUSE mountpoint under `/home/` from `/proc/self/mountinfo` outside the
 * workspace so `isMounted` and `unmountWorkspace` can still detect and detach it.
 */
const FIND_FUSE_WORKSPACE_PATH =
  "awk '{ sep = 0; for (i = 1; i <= NF; i++) if ($i == \"-\") { sep = i; break } if (sep > 0 && $(sep + 1) ~ /^fuse(\\.|$)/ && $5 ~ /^\\/home\\//) { print $5; exit } }' /proc/self/mountinfo 2>/dev/null || true";

/**
 * Runs a mount/unmount script from `/` with an explicit resolved workspace path (and
 * `outsideWorkspace: true`) so neither the shell nor any provider command wrapper holds the
 * workspace mountpoint open with `EBUSY`.
 */
const RUN_OUTSIDE_FOR_WORKSPACE = [
  'script="$1"',
  'workspace="$2"',
  "cd /",
  'exec bash -eu -c "$script" bash "$workspace"',
].join("\n");

/**
 * Runs a read-only probe script from `/` after capturing the sandbox's workspace path from `pwd -P`.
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
 * Walks the full `/proc/<pid>/status` ancestor chain so wrapper shells or `timeout` parents
 * executing this unmount command are never signaled.
 */
const RELEASE_WORKSPACE_HOLDERS_PY = [
  "import os, signal, sys, time",
  'ws = os.path.realpath(sys.argv[1]).rstrip("/")',
  "skip = {1}",
  "cur = os.getpid()",
  "while cur > 1 and cur not in skip:",
  "    skip.add(cur)",
  "    try:",
  '        with open(f"/proc/{cur}/status") as f:',
  "            ppid = 0",
  "            for line in f:",
  '                if line.startswith("PPid:"):',
  "                    ppid = int(line.split()[1]); break",
  "        cur = ppid",
  "    except OSError:",
  "        break",
  "def holders():",
  "    found = set()",
  '    for name in os.listdir("/proc"):',
  "        if not name.isdigit(): continue",
  "        pid = int(name)",
  "        if pid in skip: continue",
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
 * clean unmount script from `/` with `outsideWorkspace: true` so provider command wrappers never
 * hold the mountpoint busy and writes flush cleanly.
 */
const QUIESCE_WORKSPACE_BROWSERS_AND_UNMOUNT = [
  'script="$1"',
  'workspace="$2"',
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
  `if command -v python3 >/dev/null 2>&1; then python3 -I -c ${shellQuote(RELEASE_WORKSPACE_HOLDERS_PY)} "$workspace" >/dev/null 2>&1 || true; fi`,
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
  readonly configureBrowserEgress?: SandboxProvider["configureBrowserEgress"];
  readonly serveControlStream?: SandboxProvider["serveControlStream"];
  readonly connectTerminal?: SandboxProvider["connectTerminal"];
  readonly isRunning?: SandboxProvider["isRunning"];
  readonly isStopped?: SandboxProvider["isStopped"];
  readonly deleteMachine?: SandboxProvider["deleteMachine"];
  readonly resolveDevSandboxConnection?: SandboxProvider["resolveDevSandboxConnection"];
  readonly createDevSandbox?: SandboxProvider["createDevSandbox"];
  readonly execDevSandbox?: SandboxProvider["execDevSandbox"];
  readonly deleteDevSandbox?: SandboxProvider["deleteDevSandbox"];
  readonly saveDevTemplate?: SandboxProvider["saveDevTemplate"];
  readonly deleteDevTemplate?: SandboxProvider["deleteDevTemplate"];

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
    this.configureBrowserEgress = inner.configureBrowserEgress?.bind(inner);
    this.serveControlStream = inner.serveControlStream?.bind(inner);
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
    if (inner.resolveDevSandboxConnection) {
      this.resolveDevSandboxConnection = (userId) => inner.resolveDevSandboxConnection!(userId);
    }
    if (inner.createDevSandbox) {
      this.createDevSandbox = (request, context) => inner.createDevSandbox!(request, context);
    }
    if (inner.execDevSandbox) {
      this.execDevSandbox = (sandbox, request, context) =>
        inner.execDevSandbox!(sandbox, request, context);
    }
    if (inner.deleteDevSandbox) {
      this.deleteDevSandbox = (sandbox, signal) => inner.deleteDevSandbox!(sandbox, signal);
    }
    if (inner.saveDevTemplate) {
      this.saveDevTemplate = (sandbox, templateRef, context) =>
        inner.saveDevTemplate!(sandbox, templateRef, context);
    }
    if (inner.deleteDevTemplate) {
      this.deleteDevTemplate = (template, signal) => inner.deleteDevTemplate!(template, signal);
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

  async storageCap(computer: ComputerRef, context: AdapterContext) {
    return this.inner.storageCap?.(computer, context);
  }

  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    await this.inner.prepare(computer, context);
    if (!canMountInGuest(computer.kind)) return;

    const existing = await this.home.loadDisk(computer.botId);
    const alreadyMounted = await this.isMounted(computer, context);

    // Only reuse an existing mount when this computer also has an active tracked mount token.
    if (existing?.mountTokenId && alreadyMounted) return;

    // Do not shadow live guest-local files on a non-fresh unmounted VM (whether or not a disk or
    // stale mount token is recorded): let checkpoints keep syncing from the local workspace until
    // the VM is replaced.
    if (computer.fresh !== true && !alreadyMounted) {
      if (await this.workspaceHasFiles(computer, context)) return;
    }

    // If a stale mount survived without a tracked token (e.g. VM paused without unmounting),
    // detach it cleanly before mounting with a fresh per-session credential; fail closed if
    // detaching fails so a new token is never recorded over a stale revoked mount.
    if (alreadyMounted) {
      await this.unmountWorkspace(computer, context, false);
    }

    // Only fall back to the archive path on fresh VMs or computers without an attached disk: a
    // resumed VM whose home already lives on the remote disk must not boot into an empty local dir.
    const mounted = await this.mountDisk(computer, existing?.diskId, context, {
      allowFallback: computer.fresh === true || !existing,
    });
    // Re-run inner.prepare after mounting so provider workspace setup (e.g. CreateOS browser
    // profile directories and desktop ownership) applies on top of the mounted filesystem.
    if (mounted) {
      await this.inner.prepare(computer, context);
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
    return (
      this.inner.inspectBackgroundWork?.(computer, markerId, context) ??
      probeBackgroundWork(this.inner, computer, markerId, context)
    );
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

  async listStoppedFiles(
    computer: ComputerRef,
    dirPath: string,
    context: AdapterContext,
    options?: { savedAt?: Date },
  ) {
    // Once a computer has an attached remote disk, that disk is authoritative: never fall back
    // to a stale provider snapshot where deleted files could reappear.
    const record = await this.home.loadDisk(computer.botId);
    if (record) {
      return this.home.listStoppedFiles(computer.botId, dirPath, context);
    }
    return this.inner.listStoppedFiles?.(computer, dirPath, context, options);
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
    options?: SandboxStopOptions,
  ): Promise<SandboxStopResult> {
    const inGuest = canMountInGuest(computer.kind);
    const record = inGuest ? await this.home.loadDisk(computer.botId) : undefined;
    const tokenToRevoke = record?.mountTokenId ?? undefined;
    let unmounted = false;
    let deferRevoke = false;
    let result: SandboxStopResult;

    try {
      if (inGuest && tokenToRevoke && !options?.discardUnsaved) {
        // Never run unmount commands against an already-stopped/sleeping VM (which could wake it)
        // or an unmounted guest whose local workspace is still live.
        const awake = await this.isSandboxAwake(computer, context, true);
        // A sleeping guest can still have buffered writes. Keep its credential through
        // resume, until a normal awake stop can flush and unmount it. No timeout
        // can establish that those writes reached the disk.
        deferRevoke = !awake;
        try {
          if (awake && (await this.isMountedForTeardown(computer, context))) {
            await this.unmountWorkspace(computer, context, false);
            unmounted = true;
          }
        } catch (error) {
          // The guest can fall asleep between the probe and the flush.
          if (!isSandboxPausedError(error)) throw error;
          deferRevoke = true;
        }
      }

      result = await this.inner.stop(computer, context, options);
      if (deferRevoke) return "paused";
    } catch (error) {
      // If the sandbox is already gone at the provider, still revoke its captured mount token.
      if (inGuest && tokenToRevoke && isSandboxGoneError(error)) {
        await bestEffort(
          "revoke remote disk mount token for gone sandbox on stop",
          this.home.revokeActiveMountToken(
            computer.botId,
            { ...context, signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) },
            tokenToRevoke,
          ),
        );
        throw error;
      }
      // If the provider refused stop while the VM stays running, restore the mount so later
      // commands never observe an unmounted underlying workspace.
      if (unmounted && record) {
        await bestEffort(
          "remount remote disk after refused stop",
          this.mountDisk(
            computer,
            record.diskId,
            { ...context, signal: AbortSignal.timeout(MOUNT_TIMEOUT_MS) },
            { allowFallback: false },
          ),
        );
      }
      throw error;
    }

    if (inGuest && tokenToRevoke) {
      await bestEffort(
        "revoke remote disk mount token on stop",
        this.home.revokeActiveMountToken(
          computer.botId,
          { ...context, signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) },
          tokenToRevoke,
        ),
      );
    }
    return result;
  }

  async assertDestroyConnection(computer: ComputerRef, signal: AbortSignal) {
    await this.inner.assertDestroyConnection?.(computer, signal);
  }

  async destroy(
    computer: ComputerRef,
    context: AdapterContext,
    options?: SandboxDestroyOptions,
  ): Promise<void> {
    const inGuest = canMountInGuest(computer.kind);
    const record = inGuest ? await this.home.loadDisk(computer.botId) : undefined;
    const tokenToRevoke = record?.mountTokenId ?? undefined;
    let unmounted = false;

    if (inGuest && tokenToRevoke && (await this.isSandboxAwake(computer, context))) {
      if (options?.discardUnsaved) {
        // Recovery and deletion must still destroy a wedged VM, while still trying to flush
        // writes on a responsive VM before tearing it down.
        await bestEffort(
          "unmount remote disk before forced destroy",
          (async () => {
            const mounted = await this.isMountedForTeardown(computer, {
              ...context,
              signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            });
            if (!mounted) return;
            await this.unmountWorkspace(
              computer,
              { ...context, signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) },
              false,
            );
            unmounted = true;
          })(),
        );
      } else if (await this.isMountedForTeardown(computer, context)) {
        // Propagate unmount failures on awake mounted VMs (while ignoring gone sandboxes) so
        // update never destroys a healthy VM with unflushed writes.
        await this.unmountWorkspace(computer, context, false);
        unmounted = true;
      }
    }

    try {
      await (options
        ? this.inner.destroy(computer, context, options)
        : this.inner.destroy(computer, context));
    } catch (error) {
      if (inGuest && tokenToRevoke && isSandboxGoneError(error)) {
        await bestEffort(
          "revoke remote disk mount token for gone sandbox on destroy",
          this.home.revokeActiveMountToken(
            computer.botId,
            { ...context, signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) },
            tokenToRevoke,
          ),
        );
        throw error;
      }
      if (unmounted && record && !isSandboxGoneError(error)) {
        await bestEffort(
          "remount remote disk after refused destroy",
          this.mountDisk(
            computer,
            record.diskId,
            { ...context, signal: AbortSignal.timeout(MOUNT_TIMEOUT_MS) },
            { allowFallback: false },
          ),
        );
      }
      throw error;
    }

    if (inGuest && tokenToRevoke) {
      await bestEffort(
        "revoke remote disk mount token on destroy",
        this.home.revokeActiveMountToken(
          computer.botId,
          { ...context, signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) },
          tokenToRevoke,
        ),
      );
    }
  }

  private async mountDisk(
    computer: ComputerRef,
    knownDiskId: string | undefined,
    context: AdapterContext,
    options: { allowFallback: boolean },
  ): Promise<boolean> {
    // Verify FUSE and CLI availability before creating a disk or minting a mount token.
    // On images without the CLI or /dev/fuse, fall back to the object-API tar path cleanly.
    const preflight = await this.runScript(
      computer,
      RUN_FROM_ROOT_FOR_WORKSPACE,
      [this.home.diskProvider.preflightScript()],
      undefined,
      PROBE_TIMEOUT_MS,
      context,
    );
    if (preflight.exitCode !== 0) {
      if (options.allowFallback) {
        getLogger().warn("remote_disk.in_guest_unavailable", {
          provider: this.home.diskProvider.describe().id,
          sandboxKind: computer.kind,
          reason: preflight.stderr.trim() || `exit ${preflight.exitCode}`,
        });
        return false;
      }
      throw new Error(
        preflight.stderr.trim() || `remote disk preflight failed (exit ${preflight.exitCode})`,
      );
    }

    const workspacePath = await this.resolveWorkspacePath(computer, context);
    const diskId = knownDiskId ?? (await this.home.ensureDisk(computer.botId, context));
    const sessionId = `${computer.kind}-${computer.providerRef || randomUUID().slice(0, 8)}`;
    const mount = await this.home.issueMount(computer.botId, diskId, sessionId, context);

    try {
      const result = await this.runScript(
        computer,
        RUN_OUTSIDE_FOR_WORKSPACE,
        [mount.mountScript, workspacePath],
        mount.env,
        MOUNT_TIMEOUT_MS,
        context,
        true,
      );
      if (result.exitCode !== 0) {
        throw new Error(
          result.stderr.trim() || `remote disk mount failed (exit ${result.exitCode})`,
        );
      }
      return true;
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

  private async isSandboxAwake(
    computer: ComputerRef,
    context: AdapterContext,
    reportGone = false,
  ): Promise<boolean> {
    if (this.inner.isStopped) {
      try {
        if (await this.inner.isStopped(computer, context)) return false;
      } catch (error) {
        if (reportGone && isSandboxGoneError(error)) throw error;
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

  private async isMountedForTeardown(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<boolean> {
    try {
      return await this.isMounted(computer, context);
    } catch (error) {
      if (isSandboxGoneError(error)) return false;
      throw error;
    }
  }

  private async isMounted(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    let primaryError: unknown;
    try {
      const result = await this.runScript(
        computer,
        RUN_FROM_ROOT_FOR_WORKSPACE,
        [this.home.diskProvider.checkMountedScript()],
        undefined,
        PROBE_TIMEOUT_MS,
        context,
      );
      if (result.exitCode === 0) return true;
      if (result.exitCode === 1) return false;
      primaryError = new Error(
        result.stderr.trim() || `remote disk mount probe failed (exit ${result.exitCode})`,
      );
    } catch (error) {
      if (guestUnavailable(error)) throw error;
      primaryError = error;
    }

    // If entering `cwd: "."` failed (e.g. a crashed FUSE daemon returning ENOTCONN), locate any
    // FUSE mountpoint from `/proc/self/mountinfo` outside the workspace and re-probe it there.
    const fallbackPath = await this.findFuseWorkspacePath(computer, context);
    if (!fallbackPath) throw primaryError;
    const fallbackResult = await this.runScript(
      computer,
      RUN_OUTSIDE_FOR_WORKSPACE,
      [this.home.diskProvider.checkMountedScript(), fallbackPath],
      undefined,
      PROBE_TIMEOUT_MS,
      context,
      true,
    );
    if (fallbackResult.exitCode === 0) return true;
    if (fallbackResult.exitCode === 1) return false;
    throw new Error(
      fallbackResult.stderr.trim() ||
        `remote disk mount probe failed (exit ${fallbackResult.exitCode})`,
    );
  }

  private async findFuseWorkspacePath(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<string | undefined> {
    try {
      const result = await this.runScript(
        computer,
        FIND_FUSE_WORKSPACE_PATH,
        [],
        undefined,
        PROBE_TIMEOUT_MS,
        context,
        true,
      );
      const found = result.stdout.trim();
      return result.exitCode === 0 && found.startsWith("/") ? found : undefined;
    } catch (error) {
      if (guestUnavailable(error)) throw error;
      return undefined;
    }
  }

  private async workspaceHasFiles(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<boolean> {
    const result = await this.runScript(
      computer,
      CHECK_WORKSPACE_HAS_FILES,
      [],
      undefined,
      PROBE_TIMEOUT_MS,
      context,
    );
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    throw new Error(
      result.stderr.trim() || `remote disk workspace probe failed (exit ${result.exitCode})`,
    );
  }

  private async resolveWorkspacePath(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<string> {
    let primaryError: unknown;
    try {
      const result = await this.runScript(
        computer,
        RESOLVE_WORKSPACE_PATH,
        [],
        undefined,
        PROBE_TIMEOUT_MS,
        context,
      );
      const resolved = result.stdout.trim();
      if (result.exitCode === 0 && resolved.startsWith("/")) return resolved;
      primaryError = new Error(
        result.stderr.trim() || `failed to resolve workspace path (exit ${result.exitCode})`,
      );
    } catch (error) {
      if (guestUnavailable(error)) throw error;
      primaryError = error;
    }
    const fallbackPath = await this.findFuseWorkspacePath(computer, context);
    if (fallbackPath) return fallbackPath;
    throw primaryError;
  }

  private async unmountWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    ignoreErrors: boolean,
  ): Promise<void> {
    const unmountScript = this.home.diskProvider.unmountScript();
    try {
      const workspacePath = await this.resolveWorkspacePath(computer, context);
      const result = await this.runScript(
        computer,
        QUIESCE_WORKSPACE_BROWSERS_AND_UNMOUNT,
        [unmountScript, workspacePath],
        undefined,
        UNMOUNT_TIMEOUT_MS,
        context,
        true,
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
    outsideWorkspace = false,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    let exitCode = 1;
    let stdout = "";
    let stderr = "";
    for await (const event of this.inner.execute(
      computer,
      {
        argv: ["bash", "-eu", "-c", script, "bash", ...args],
        ...(outsideWorkspace ? { outsideWorkspace: true } : { cwd: "." }),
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

// A different working directory cannot help when the guest itself is unavailable.
function guestUnavailable(error: unknown) {
  return (
    isSandboxGoneError(error) || isSandboxPausedError(error) || isSandboxUnsafeStopError(error)
  );
}

function canMountInGuest(kind: string): boolean {
  return sandboxKindCapabilities(kind).remoteDiskMount === "in-guest";
}
