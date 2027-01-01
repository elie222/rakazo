import type { DesktopAccess, Sandbox, SandboxClient } from "@clusterbase/sdk";
import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerFileEntry,
  ComputerInput,
  ComputerRef,
  ControlLeaseRef,
  PageBrowserCommand,
  PortableFile,
  ProcessEvent,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
  TerminalRequest,
  UnreferencedMachine,
  UnreferencedMachineRecords,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { SandboxSizeUnavailableError } from "@rakazo/adapter-kit";
import { abortableDelay, deadlineSignal } from "@rakazo/core";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { SCREEN_PROXY_TTL_MS } from "@rakazo/core/node/screen-capability";
import { machineCleanupDeadline } from "../../../computers/sandbox/sandbox-cleanup.js";
import { sandboxCommandArgv } from "../../../computers/sandbox/sandbox-command-environment.js";
import { computerGoneError } from "../../../computers/sandbox/sandbox-errors.js";
import {
  shellExportScript,
  sourceEnvironmentCommand,
} from "../../../computers/sandbox/sandbox-shell-environment.js";
import {
  boundedComputerActions,
  clampRounded,
  workspaceCwd,
  workspacePath,
  workspaceRelativePath,
} from "../../../computers/screens/computer-support.js";
import { extraDisplayActionCommand } from "../../../computers/screens/extra-displays.js";
import { observationSnapshot } from "../../../computers/screens/linux-desktop.js";
import { preparePageBrowser, runPageBrowser } from "./clusterbase-browser.js";
import { desktopControl, terminalControl } from "./clusterbase-control.js";
import { inputScreen, observeScreen, viewer, withScreen } from "./clusterbase-screen.js";

import { exportFiles, installFiles, readWorkspaceFile, scratch } from "./clusterbase-workspace.js";

const WORKSPACE = "/workspace";

export class ClusterbaseSandbox implements SandboxProvider {
  constructor(
    private readonly client: SandboxClient,
    private readonly machines?: UnreferencedMachineRecords,
  ) {}

  describe() {
    return {
      id: "clusterbase",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: true,
        pty: true,
        snapshots: true,
        takeover: true,
        persistentHome: true,
        multiScreen: false,
      },
    };
  }

  async isRunning(computer: ComputerRef, context: AdapterContext) {
    return (await this.guestState(computer, context)) === "running";
  }

  async isStopped(computer: ComputerRef, context: AdapterContext) {
    return (await this.guestState(computer, context)) === "paused";
  }

  private async guestState(computer: ComputerRef, context: AdapterContext) {
    if (computer.kind !== "clusterbase") return;
    const record = (await this.lookup(computer.providerRef, context.signal))?.initial;
    if (record?.status !== "running") return;
    if (!record.vmStatus) throw new Error("Clusterbase guest state is unavailable");
    return record.vmStatus;
  }

  async provision(request: Parameters<SandboxProvider["provision"]>[0], context: AdapterContext) {
    if (request.botId !== context.botId)
      throw new Error("Clusterbase requires a dedicated bot computer");
    if (request.size) throw new SandboxSizeUnavailableError("not_offered");
    const options = { signal: context.signal };
    const existing = request.providerRef
      ? await this.lookup(request.providerRef, context.signal)
      : undefined;
    if (request.providerRef && !existing && (request.resumeOnly || !request.savedAt))
      throw computerGoneError("Clusterbase", request.providerRef);
    // The durable key is also the provider reference. Cleanup can resolve it
    // even when the process died before receiving the sandbox ID.
    let providerRef = request.providerRef;
    if (!existing) {
      if (!request.beginCreate) throw new Error("Missing machine reservation");
      providerRef = (await request.beginCreate({})).key;
      await this.machines?.record(
        { provider: "clusterbase", machineId: providerRef, homeKey: request.botId },
        machineCleanupDeadline(),
      );
      await this.client.create(
        { template: { system: "desktop" }, ttlSeconds: 0, idempotencyKey: providerRef },
        options,
      );
    }
    if (!providerRef) throw new Error("Missing Clusterbase machine reference");
    return {
      id: providerRef,
      providerRef,
      botId: request.botId,
      kind: "clusterbase",
      fresh: !existing,
    };
  }

  private async lookup(key: string, signal: AbortSignal): Promise<Sandbox | undefined> {
    try {
      const sandbox = await this.client.getByKey(key, { signal });
      return sandbox.initial.status === "deleted" ? undefined : sandbox;
    } catch (error) {
      const { SandboxError } = await import("@clusterbase/sdk");
      if (error instanceof SandboxError && error.code === "not_found") return undefined;
      throw error;
    }
  }

  private async connect(computer: ComputerRef, context: AdapterContext) {
    if (computer.kind !== "clusterbase") throw new Error("Expected a Clusterbase computer");
    const sandbox = await this.lookup(computer.providerRef, context.signal);
    if (!sandbox) throw computerGoneError("Clusterbase", computer.providerRef);
    return sandbox;
  }

  billsWhileRunning(): boolean {
    return true;
  }

  async prepare(computer: ComputerRef, context: AdapterContext) {
    const sandbox = await this.connect(computer, context);
    const options = { signal: context.signal };
    const record = await sandbox.waitUntilRunning(options);
    if (record.vmStatus !== "running") await sandbox.resume(options);
    await preparePageBrowser(sandbox, context.signal);
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    if (!request.argv[0]) throw new Error("Expected a command");
    for (const name of request.unsetEnv ?? []) {
      if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(name))
        throw new Error("Invalid command environment name");
    }
    const sandbox = await this.connect(computer, context);
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    const workingDir = request.outsideWorkspace ? "/" : workspaceCwd(WORKSPACE, request.cwd);
    const argv = sandboxCommandArgv(request);
    const script = shellExportScript(request.env ?? {});
    for await (const dir of script ? scratch(sandbox, context.signal) : [null]) {
      let args = ["--", ...argv];
      if (dir) {
        const file = `${dir}/env`;
        await sandbox.files.writeText(file, script, { signal: context.signal });
        const load = sourceEnvironmentCommand(`${WORKSPACE}/${file}`, 'exec "$@"');
        args = ["--", "bash", "-c", load, "command", ...argv];
      }
      if (request.pty) {
        yield* executePty(sandbox, args, workingDir, timeoutMs, context.signal);
        return;
      }
      const result = await sandbox.commands.run("env", args, {
        workingDir,
        timeoutSeconds: Math.ceil(timeoutMs / 1000),
        timeoutMs: timeoutMs + 5000,
        signal: context.signal,
      });
      if (result.stdout) yield { type: "stdout", data: result.stdout };
      if (result.stderr) yield { type: "stderr", data: result.stderr };
      if (result.error && !result.timedOut && result.exitCode === 0)
        throw new Error("Guest command failed");
      yield { type: "exit", code: result.timedOut ? 124 : result.exitCode };
    }
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const sandbox = await this.connect(computer, context);
    const result = await sandbox.files.list(workspacePath(WORKSPACE, directory), {
      signal: context.signal,
    });
    if (result.truncated) throw new Error("Clusterbase directory listing is incomplete");
    const entries: ComputerFileEntry[] = [];
    for (const { path, kind, size } of result.entries) {
      if (kind === "dir" || kind === "file")
        entries.push({ path: workspaceRelativePath(WORKSPACE, path), kind, size: Number(size) });
    }
    return entries;
  }

  async readFile(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    const sandbox = await this.connect(computer, context);
    return readWorkspaceFile(
      sandbox,
      workspaceRelativePath(WORKSPACE, path),
      context.signal,
      options?.maxBytes,
    );
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    const sandbox = await this.connect(computer, context);
    await installFiles(
      sandbox,
      [{ ...file, path: workspaceRelativePath(WORKSPACE, file.path) }],
      context.signal,
    );
  }

  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ) {
    yield* exportFiles(await this.connect(computer, context), context.signal, limits);
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ) {
    const sandbox = await this.connect(computer, context);
    await installFiles(sandbox, files, context.signal);
  }

  async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    if (request.view !== "stream") throw new Error("Expected a desktop stream");
    if (request.interactive && !request.controlToken) throw new Error("Missing control lease");
    const sandbox = await this.connect(computer, context);
    const grant = await sandbox.desktop.view({
      signal: context.signal,
      ttlSeconds: SCREEN_PROXY_TTL_MS / 1000,
    });
    const page = await viewer(grant, deadlineSignal(30_000, context.signal));
    return {
      ...page,
      providerStream: request.interactive,
      upstreamExpiresAt: Date.parse(grant.expiresAt),
    };
  }

  async connectTerminal(_computer: ComputerRef, request: TerminalRequest) {
    if (!request.controlToken) throw new Error("Missing control lease");
    return { providerStream: true as const };
  }

  async serveControlStream(
    computer: ComputerRef,
    request: { kind: "screen" } | { kind: "terminal"; cwd?: string },
    stream: import("node:stream").Duplex,
    signal: AbortSignal,
  ) {
    if (computer.kind !== "clusterbase") throw new Error("Expected a Clusterbase computer");
    const sandbox = await this.client.getByKey(computer.providerRef, { signal });
    if (request.kind === "terminal") return terminalControl(sandbox, stream, signal, request.cwd);
    return desktopControl(sandbox, stream, signal);
  }

  async observe(computer: ComputerRef, context: AdapterContext) {
    const sandbox = await this.connect(computer, context);
    const grant = await sandbox.desktop.view({ signal: context.signal });
    return withScreen(grant, context.signal, observeScreen);
  }

  async snapshot(computer: ComputerRef, context: AdapterContext) {
    return observationSnapshot(await this.observe(computer, context));
  }

  async act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    const actions = boundedComputerActions(request.actions);
    if (actions.length) {
      await this.withControl(computer, context, async (sandbox) => {
        const signal = deadlineSignal(45_000, context.signal);
        for (const action of actions) {
          signal.throwIfAborted();
          if (
            action.kind === "pointer" &&
            (!Number.isFinite(action.x) || !Number.isFinite(action.y))
          )
            throw new Error("Invalid desktop coordinates");
          const command = extraDisplayActionCommand({ display: ":99", displayNumber: 99 }, action);
          const result = await sandbox.commands.run("bash", ["-ec", command], {
            workingDir: WORKSPACE,
            signal,
            timeoutSeconds: 8,
          });
          if (result.exitCode !== 0 || result.error || result.timedOut)
            throw new Error("Clusterbase desktop action failed");
        }
      });
    }
    if (request.settleMs)
      await abortableDelay(clampRounded(request.settleMs, 0, 5000), context.signal);
    return {
      completed: actions.length,
      ...(request.observe === false ? {} : { observation: await this.observe(computer, context) }),
    };
  }

  async pageBrowser(computer: ComputerRef, request: PageBrowserCommand, context: AdapterContext) {
    return this.withControl(
      computer,
      context,
      (sandbox) => runPageBrowser(sandbox, request, context.signal),
      120,
    );
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    lease: ControlLeaseRef,
    context: AdapterContext,
  ) {
    if (lease.holder !== "bot") throw new Error("Expected bot control");
    await this.withControl(computer, context, (_, control) =>
      withScreen(control, context.signal, (screen) => inputScreen(screen, input)),
    );
  }

  private async withControl<T>(
    computer: ComputerRef,
    context: AdapterContext,
    apply: (sandbox: Sandbox, control: DesktopAccess) => Promise<T>,
    ttlSeconds?: number,
  ) {
    if (!context.botId || context.botId !== computer.botId)
      throw new Error("Expected dedicated bot control");
    const sandbox = await this.connect(computer, context);
    const control = await sandbox.desktop.acquireControl({ signal: context.signal, ttlSeconds });
    try {
      return await apply(sandbox, control);
    } finally {
      await control.release({ timeoutMs: 5000 });
    }
  }

  async stop(computer: ComputerRef, context: AdapterContext) {
    if (computer.kind !== "clusterbase") throw new Error("Expected a Clusterbase computer");
    const box = await this.lookup(computer.providerRef, context.signal);
    await box?.pause({ signal: context.signal });
  }

  async destroy(computer: ComputerRef, context: AdapterContext) {
    await this.deleteMachine(
      { provider: computer.kind, machineId: computer.providerRef },
      context.signal,
    );
  }

  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal) {
    if (machine.provider !== "clusterbase") throw new Error("Expected a Clusterbase machine");
    try {
      const sandbox = await this.lookup(machine.machineId, signal);
      if (sandbox) await this.deleteDesktop(sandbox, signal);
    } catch (error) {
      const { SandboxError } = await import("@clusterbase/sdk");
      if (!(error instanceof SandboxError && error.code === "not_found")) throw error;
    }
  }

  private async deleteDesktop(sandbox: Sandbox, caller: AbortSignal) {
    const signal = deadlineSignal(120_000, caller);
    let record = await sandbox.delete({ signal });
    while (record.status === "destroying") {
      await abortableDelay(300, signal);
      record = await sandbox.get({ signal });
    }
    if (record.status !== "deleted") throw new Error("Clusterbase deletion was not confirmed");
  }
}

// A detached SDK terminal continues running. Bound it inside the guest even
// when the connection is lost before the server returns a session ID.
async function* executePty(
  sandbox: Sandbox,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): AsyncIterable<ProcessEvent> {
  const terminal = await sandbox.terminals.start("timeout", {
    args: ["--kill-after=5s", `${timeoutMs / 1000}s`, "env", ...args],
    cwd,
    rows: 24,
    cols: 80,
    timeoutMs: timeoutMs + 10_000,
    signal,
  });
  const decoder = new TextDecoder();
  let exited = false;
  try {
    for await (const event of terminal) {
      if (event.type === "exit") {
        exited = true;
        const tail = decoder.decode();
        if (tail) yield { type: "stdout", data: tail };
        yield { type: "exit", code: event.exitCode };
        return;
      }
      const data = decoder.decode(event.data, { stream: true });
      if (data) yield { type: "stdout", data };
    }
    throw new Error("Terminal disconnected before command exit");
  } finally {
    terminal.detach();
    if (!exited) await sandbox.terminals.terminate(terminal.id, { timeoutMs: 5000 });
  }
}
