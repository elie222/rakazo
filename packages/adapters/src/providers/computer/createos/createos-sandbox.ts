import { setTimeout as delay } from "node:timers/promises";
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
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
  UnreferencedMachine,
} from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError, SandboxUnavailableError } from "@rakazo/adapter-kit";
import { ResponseTooLargeError } from "@rakazo/core";
import {
  browserProfilePathForScreen,
  DEFAULT_DESKTOP_ENV,
  quiesceBrowserProfilesCommand,
} from "@rakazo/core/node/desktop-runtime";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { computerIdleSleepEnabled, sandboxIdleMs } from "../../../computers/computer-idle.js";
import {
  deleteUnreferencedMachine,
  recordUnreferencedMachine,
} from "../../../computers/sandbox/sandbox-cleanup.js";
import {
  abortedCommandEvents,
  timedOutCommandEvents,
} from "../../../computers/sandbox/sandbox-command-events.js";
import { isSandboxNotFoundError } from "../../../computers/sandbox/sandbox-errors.js";
import { screenSessionKey } from "../../../computers/screens/computer-screens.js";
import {
  boundedComputerActions,
  clampRounded,
  computerObservation,
  normalizeWorkspacePath,
  shellQuote,
  workspacePath,
  workspaceRelativePath,
} from "../../../computers/screens/computer-support.js";
import {
  linkPythonCommand,
  observationSnapshot,
} from "../../../computers/screens/linux-desktop.js";
import { shouldSkipPortableWorkspaceFile } from "../../../storage/workspace-save-policy.js";
import { CHROME_OPEN_TAB_SCRIPT, launchChromeCommand } from "./createos-browser.js";
import type {
  CreateOSExecResponse,
  CreateOSSandboxProviderOptions,
  CreateOSView,
} from "./createos-client.js";
import {
  CREATEOS_WORKSPACE,
  CreateOSClient,
  CreateOSHttpError,
  createosSandboxGone,
  ignoreMissingCreateOSResource,
} from "./createos-client.js";
import { MAX_CREATEOS_SUCCESS_RESPONSE_BYTES, readCreateOSBody } from "./createos-response.js";
import { CreateOSScreens } from "./createos-screens.js";

export { CHROME_OWNS_DEBUG_PORT_SCRIPT } from "./createos-browser.js";
export {
  CreateOSHttpError,
  type CreateOSSandboxProviderOptions,
  isAllowedCreateOSScreenUrl,
} from "./createos-client.js";
export { CREATEOS_SCREEN_MAP_SCRIPT, CREATEOS_SCREEN_MAP_SENTINEL } from "./createos-screens.js";

const CREATEOS_BROWSER_PROFILES = `${CREATEOS_WORKSPACE}/.browser-profiles`;
const CREATEOS_FIREFOX_PROFILE = `${CREATEOS_BROWSER_PROFILES}/firefox`;

function createosDesktopEnv() {
  return {
    ...DEFAULT_DESKTOP_ENV,
    homeDir: "/home/desktop",
    workspaceDir: CREATEOS_WORKSPACE,
    browserProfilesDir: CREATEOS_BROWSER_PROFILES,
  };
}

/** Same chromium-bot-<hash> directory hard delete removes for this bot. */
function createosChromiumProfile(screenId: string) {
  return browserProfilePathForScreen(screenId, createosDesktopEnv());
}

const DEFAULT_CREATEOS_SHAPE = "s-2vcpu-2gb";
const DEFAULT_CREATEOS_ROOTFS = "desktop:1";
const MAX_CREATEOS_AUTO_PAUSE_SECONDS = 86_400;

/** Statuses CreateOS moves out of on its own. */
const TRANSITIONAL_CREATEOS_STATUSES = new Set(["creating", "pausing", "resuming", "forking"]);
/** Statuses from which a sandbox never runs again. */
const GONE_CREATEOS_STATUSES = new Set(["destroying", "destroyed", "failed"]);

export class CreateOSSandboxProvider implements SandboxProvider {
  billsWhileRunning(): boolean {
    return true;
  }

  private readonly client: CreateOSClient;
  private readonly screens: CreateOSScreens;
  private readonly shape: string;
  private readonly rootfs: string;

  constructor(private readonly options: CreateOSSandboxProviderOptions) {
    this.client = new CreateOSClient(options, (id, context) => this.ensureRunning(id, context));
    this.screens = new CreateOSScreens(this.client);
    this.shape = options.shape?.trim() || DEFAULT_CREATEOS_SHAPE;
    this.rootfs = options.rootfs?.trim() || DEFAULT_CREATEOS_ROOTFS;
  }

  describe() {
    return {
      id: "createos",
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
    },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    const autoPause = createosAutoPauseSeconds();
    if (request.providerRef && request.providerKind === "createos") {
      const id = request.providerRef;
      try {
        await this.ensureRunning(id, context);
        // Sandboxes created under earlier idle settings keep their old auto-pause otherwise.
        // Best-effort: a running sandbox stays usable without it.
        await this.client
          .requestJson(
            "PATCH",
            `/v1/sandboxes/${encodeURIComponent(id)}`,
            autoPause === undefined
              ? { disable_auto_pause: true }
              : { auto_pause_after_seconds: autoPause },
            context,
          )
          .catch((error: unknown) => {
            if (isSandboxNotFoundError(error)) throw error;
          });
        return this.ref(id, request.botId, false);
      } catch (error) {
        if (!isSandboxNotFoundError(error)) throw error;
      }
    }

    const created = await this.client.postJson<CreateOSView>(
      "/v1/sandboxes",
      {
        shape: this.shape,
        rootfs: this.rootfs,
        ingress_enabled: true,
        ...(autoPause === undefined ? {} : { auto_pause_after_seconds: autoPause }),
      },
      context,
    );
    if (!created?.id) throw new Error("CreateOS did not return a sandbox id");
    await recordUnreferencedMachine(this.options.unreferencedMachines, {
      provider: "createos",
      machineId: created.id,
      homeKey: request.botId,
    });
    try {
      const settled = await this.waitUntilSettled(created.id, context);
      if (settled.status !== "running") throw new Error(`CreateOS sandbox is ${settled.status}`);
    } catch (error) {
      await this.abandonSandbox(created.id, request.botId);
      throw error;
    }
    return this.ref(created.id, request.botId, true);
  }

  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (computer.kind !== "createos") return false;
    try {
      return (await this.client.getSandbox(computer.providerRef, context)).status === "running";
    } catch (error) {
      if (isSandboxNotFoundError(error)) return false;
      throw error;
    }
  }

  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const profile = createosChromiumProfile(screenSessionKey(context));
    await this.executeChecked(
      computer,
      [
        "bash",
        "-lc",
        [
          `mkdir -p ${shellQuote(CREATEOS_WORKSPACE)} ${shellQuote(profile)} ${shellQuote(CREATEOS_FIREFOX_PROFILE)}`,
          "mkdir -p /tmp/runtime-desktop",
          "chmod 700 /tmp/runtime-desktop",
          "mkdir -p /home/desktop/.config",
          `ln -sfn ${shellQuote(profile)} /home/desktop/.config/google-chrome`,
          `ln -sfn ${shellQuote(profile)} /home/desktop/.config/chromium`,
          `ln -sfn ${shellQuote(CREATEOS_FIREFOX_PROFILE)} /home/desktop/.mozilla`,
          `chown -R desktop:desktop ${shellQuote(CREATEOS_WORKSPACE)} /home/desktop/.config /home/desktop/.mozilla /tmp/runtime-desktop`,
          `{ ${linkPythonCommand()}; }`,
        ].join(" && "),
      ],
      context,
    );
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    let result: CreateOSExecResponse;
    try {
      result = await this.client.runCommand(computer, request, context, timeoutMs);
    } catch (error) {
      if (context.signal.aborted) {
        yield* abortedCommandEvents();
        return;
      }
      if (!isTimeoutAbort(error)) throw error;
      yield* timedOutCommandEvents(timeoutMs);
      return;
    }
    if (result.result?.stdout) yield { type: "stdout", data: result.result.stdout };
    if (result.result?.stderr) yield { type: "stderr", data: result.result.stderr };
    if (result.result?.error) yield { type: "stderr", data: `${result.result.error}\n` };
    yield { type: "exit", code: result.result?.exit_code ?? (result.result?.error ? 1 : 0) };
  }

  async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    return this.screens.connectScreen(computer, request, context);
  }

  async setScreenControl(
    _computer: ComputerRef,
    interactive: boolean,
    _context: AdapterContext,
    controlToken?: string,
  ): Promise<void> {
    // Release, expiry, and demotion pass the lease id. CreateOS cannot flip an
    // existing noVNC socket; the screen proxy drops it once this lease is cleared.
    if (!interactive) return;
    if (!controlToken) throw new Error("interactive screen requires a control token");
    throw new Error("CreateOS screen control changes are unsupported");
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    _lease: ControlLeaseRef,
    context: AdapterContext,
  ): Promise<void> {
    await this.applyAction(computer, input, context);
  }

  async observe(computer: ComputerRef, context: AdapterContext): Promise<ComputerObservation> {
    const screenId = await this.screens.resolveScreen(computer, context);
    const [image, size, cursor, window] = await Promise.all([
      this.getBytes(
        `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}/computer/screenshot?screen_id=${encodeURIComponent(screenId)}`,
        context,
        "image/png",
      ),
      this.client
        .getJson<{ width: number; height: number }>(
          `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}/computer/screen?screen_id=${encodeURIComponent(screenId)}`,
          context,
        )
        .catch(() => undefined),
      this.client
        .getJson<{ x: number; y: number }>(
          `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}/computer/cursor?screen_id=${encodeURIComponent(screenId)}`,
          context,
        )
        .catch(() => undefined),
      this.client
        .getJson<{ id: string; title?: string }>(
          `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}/computer/windows/current?screen_id=${encodeURIComponent(screenId)}`,
          context,
        )
        .catch(() => undefined),
    ]);
    return computerObservation(image, {
      mimeType: "image/png",
      width: size?.width ?? 1280,
      height: size?.height ?? 800,
      cursor,
      activeWindow: window,
    });
  }

  async act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    const actions = boundedComputerActions(request.actions);
    let completed = 0;
    for (const action of actions) {
      if (context.signal.aborted)
        throw context.signal.reason ?? new Error("computer action aborted");
      await this.applyAction(computer, action, context);
      completed += 1;
    }
    if (request.settleMs)
      await delay(clampRounded(request.settleMs, 0, 5_000), undefined, { signal: context.signal });
    return {
      completed,
      ...(request.observe === false ? {} : { observation: await this.observe(computer, context) }),
    };
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const relative = workspaceRelativePath(CREATEOS_WORKSPACE, directory);
    const target = workspacePath(CREATEOS_WORKSPACE, relative);
    const script = `
import json, os, stat, sys
root = sys.argv[1]
out = []
try:
    root_stat = os.lstat(root)
except OSError:
    print(json.dumps(out))
    raise SystemExit(0)
if not stat.S_ISDIR(root_stat.st_mode):
    print(json.dumps(out))
    raise SystemExit(0)
for name in os.listdir(root):
    path = os.path.join(root, name)
    try:
        st = os.lstat(path)
    except OSError:
        continue
    if stat.S_ISLNK(st.st_mode):
        continue
    out.append({"name": name, "kind": "dir" if stat.S_ISDIR(st.st_mode) else "file", "size": st.st_size, "executable": bool(st.st_mode & stat.S_IXUSR)})
print(json.dumps(out))
`;
    const result = await this.client.runCommand(
      computer,
      { argv: ["python3", "-I", "-c", script, target] },
      context,
      boundedSandboxCommandTimeoutMs(undefined),
    );
    if ((result.result?.exit_code ?? 1) !== 0)
      throw new Error(result.result?.stderr || "list files failed");
    const entries = JSON.parse(result.result?.stdout || "[]") as Array<{
      name: string;
      kind: "file" | "dir";
      size: number;
      executable?: boolean;
    }>;
    return entries.map((entry) => ({
      path: normalizeWorkspacePath(relative ? `${relative}/${entry.name}` : entry.name),
      kind: entry.kind,
      size: entry.size,
      ...(entry.kind === "file" && entry.executable ? { executable: true } : {}),
    }));
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    const target = workspacePath(CREATEOS_WORKSPACE, filePath);
    if (options?.maxBytes !== undefined) {
      const stat = await this.client.runCommand(
        computer,
        { argv: ["stat", "-c", "%s", target] },
        context,
        boundedSandboxCommandTimeoutMs(undefined),
      );
      const size = Number((stat.result?.stdout ?? "").trim());
      if (Number.isFinite(size) && size > options.maxBytes) {
        throw new SandboxFileTooLargeError(options.maxBytes);
      }
    }
    try {
      return await this.getBytes(
        `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}/files?path=${encodeURIComponent(target)}`,
        context,
        "application/octet-stream",
        options?.maxBytes ?? MAX_CREATEOS_SUCCESS_RESPONSE_BYTES,
      );
    } catch (error) {
      // The file can grow between the size check and the read.
      if (options?.maxBytes !== undefined && error instanceof ResponseTooLargeError) {
        throw new SandboxFileTooLargeError(options.maxBytes, { cause: error });
      }
      throw error;
    }
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    await this.putFile(computer, file, context);
  }

  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
  ): AsyncIterable<PortableFile> {
    // Dirty state does not survive a process restart or a second provider
    // instance, and skipping the walk commits an empty checkpoint over the home.
    if (!(await this.hasExportableWorkspaceFiles(computer, "", context))) return;
    // Preferences and Local State stay in the export. Close every Chromium profile
    // the walk copies. Browsers outside those directories keep running.
    await this.executeChecked(
      computer,
      ["bash", "-lc", quiesceBrowserProfilesCommand(createosDesktopEnv())],
      context,
    );
    yield* this.walkWorkspace(computer, "", context);
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<void> {
    for await (const file of files) {
      if (shouldSkipPortableWorkspaceFile(file.path)) continue;
      await this.putFile(computer, file, context);
    }
  }

  async snapshot(computer: ComputerRef, context: AdapterContext) {
    return observationSnapshot(await this.observe(computer, context));
  }

  async keepAlive(computer: ComputerRef): Promise<void> {
    // GET does not count as activity. An exec resets auto-pause, and callers do
    // not pass an AdapterContext through HostAwareSandbox.
    const context: AdapterContext = {
      operationId: "computer.keepAlive",
      traceId: "computer.keepAlive",
      spaceId: "createos",
      userId: "createos",
      signal: AbortSignal.timeout(15_000),
    };
    await this.client.runCommand(computer, { argv: ["true"] }, context, 10_000);
  }

  async releaseScreen(computer: ComputerRef, context: AdapterContext): Promise<void> {
    return this.screens.releaseScreen(computer, context);
  }

  async stop(computer: ComputerRef, context: AdapterContext): Promise<void> {
    this.screens.forget(computer.providerRef);
    const id = computer.providerRef;
    try {
      await this.client.postJson(
        `/v1/sandboxes/${encodeURIComponent(id)}/pause`,
        undefined,
        context,
      );
    } catch (error) {
      if (isSandboxNotFoundError(error)) return;
      // Pause is only valid while running; CreateOS may already be pausing it on its own.
      if (!(error instanceof CreateOSHttpError && error.status === 409)) throw error;
      const current = await this.waitUntilSettled(id, context).catch((settleError: unknown) => {
        if (isSandboxNotFoundError(settleError)) return undefined;
        throw settleError;
      });
      if (current && current.status !== "paused" && !GONE_CREATEOS_STATUSES.has(current.status)) {
        throw error;
      }
    }
  }

  async destroy(computer: ComputerRef, context: AdapterContext): Promise<void> {
    this.screens.forget(computer.providerRef);
    await this.client
      .request("DELETE", `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}`, context)
      .catch(ignoreMissingCreateOSResource);
  }

  private ref(id: string, botId: string, fresh: boolean): ComputerRef {
    return { id, botId, kind: "createos", providerRef: id, fresh };
  }

  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await this.deleteSandbox(machine.machineId, signal);
  }

  private async applyAction(
    computer: ComputerRef,
    action: ComputerAction | ComputerInput,
    context: AdapterContext,
  ): Promise<void> {
    const screenId = await this.screens.resolveScreen(computer, context);
    const root = `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}/computer`;
    const query = `screen_id=${encodeURIComponent(screenId)}`;
    if (action.kind === "key") {
      await this.client.postJson(
        `${root}/keyboard/press?${query}`,
        { keys: [...(action.modifiers ?? []), action.key] },
        context,
      );
      return;
    }
    if (action.kind === "clipboard") {
      await this.client.putJson(`${root}/clipboard?${query}`, { text: action.text }, context);
      return;
    }
    if (action.kind === "pointer") {
      if (action.type === "move")
        await this.client.postJson(
          `${root}/mouse/move?${query}`,
          { x: action.x, y: action.y },
          context,
        );
      else if (action.type === "click") {
        await this.client.postJson(
          `${root}/mouse/click?${query}`,
          {
            x: action.x,
            y: action.y,
            button: action.button ?? "left",
          },
          context,
        );
      } else {
        await this.client.postJson(
          `${root}/mouse/${action.type}?${query}`,
          { button: action.button ?? "left" },
          context,
        );
      }
      return;
    }
    if (action.kind === "scroll") {
      if (action.direction === "left" || action.direction === "right") {
        throw new Error("CreateOS computers can only scroll up or down");
      }
      // Given a point, the pointer moves there first, so the wheel scrolls what is under it.
      if (action.x !== undefined && action.y !== undefined) {
        await this.client.postJson(
          `${root}/mouse/move?${query}`,
          { x: action.x, y: action.y },
          context,
        );
      }
      await this.client.postJson(
        `${root}/mouse/scroll?${query}`,
        {
          direction: action.direction,
          amount: clampRounded(action.amount ?? 3, 1, 20),
        },
        context,
      );
      return;
    }
    if (action.kind === "wait") {
      await delay(clampRounded(action.ms, 0, 5_000), undefined, { signal: context.signal });
      return;
    }
    if (action.kind === "open") {
      const target = /^https?:\/\//i.test(action.path)
        ? action.path
        : workspacePath(CREATEOS_WORKSPACE, action.path);
      if (/^https?:\/\//i.test(target)) {
        await this.launchBrowser(computer, target, context);
        return;
      }
      await this.client.postJson(`${root}/open?${query}`, { target }, context);
      return;
    }
    if (isBrowserApplication(action.application)) {
      await this.launchBrowser(computer, action.uri ?? "about:blank", context);
      return;
    }
    await this.client.postJson(
      `${root}/launch?${query}`,
      {
        application: action.application,
        ...(action.uri ? { uri: action.uri } : {}),
      },
      context,
    );
  }

  private async launchBrowser(
    computer: ComputerRef,
    uri: string,
    context: AdapterContext,
    options: { settleMs?: number } = {},
  ): Promise<void> {
    const profile = createosChromiumProfile(screenSessionKey(context));
    if (await this.openBrowserTab(computer, uri, profile, context)) {
      const settleMs = clampRounded(options.settleMs ?? 1_000, 0, 5_000);
      if (settleMs > 0) await delay(settleMs, undefined, { signal: context.signal });
      return;
    }
    const settleMs = clampRounded(options.settleMs ?? 1_000, 0, 5_000);
    await this.executeChecked(
      computer,
      launchChromeCommand(profile, uri, settleMs),
      context,
      16_000 + settleMs,
    );
  }

  private async openBrowserTab(
    computer: ComputerRef,
    uri: string,
    profile: string,
    context: AdapterContext,
  ): Promise<boolean> {
    const result = await this.client.runCommand(
      computer,
      { argv: ["python3", "-I", "-c", CHROME_OPEN_TAB_SCRIPT, uri, profile] },
      context,
      3_000,
    );
    return (result.result?.exit_code ?? 1) === 0;
  }

  private async putFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    const target = workspacePath(CREATEOS_WORKSPACE, file.path);
    await this.client.request(
      "PUT",
      `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}/files?path=${encodeURIComponent(target)}`,
      context,
      { body: toArrayBuffer(file.content), contentType: "application/octet-stream" },
    );
    if (file.executable) {
      await this.executeChecked(computer, ["chmod", "700", target], context);
    }
  }

  private async *walkWorkspace(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): AsyncIterable<PortableFile> {
    const entries = await this.listFiles(computer, directory, context);
    for (const entry of entries) {
      if (shouldSkipCreateOSWorkspaceFile(entry.path, entry.kind === "dir")) continue;
      if (entry.kind === "dir") {
        yield* this.walkWorkspace(computer, entry.path, context);
      } else {
        yield {
          path: entry.path,
          content: await this.readFile(computer, entry.path, context),
          executable: entry.executable,
        };
      }
    }
  }

  private async hasExportableWorkspaceFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<boolean> {
    const entries = await this.listFiles(computer, directory, context);
    for (const entry of entries) {
      if (shouldSkipCreateOSWorkspaceFile(entry.path, entry.kind === "dir")) continue;
      if (entry.kind === "file") return true;
      if (await this.hasExportableWorkspaceFiles(computer, entry.path, context)) return true;
    }
    return false;
  }

  /** Deletes a sandbox that will not run, so it stops counting against the quota. */
  private abandonSandbox(id: string, homeKey?: string): Promise<void> {
    return deleteUnreferencedMachine(
      this.options.unreferencedMachines,
      { provider: "createos", machineId: id, ...(homeKey && { homeKey }) },
      (signal) => this.deleteSandbox(id, signal),
    );
  }

  private async deleteSandbox(id: string, signal: AbortSignal): Promise<void> {
    const context: AdapterContext = {
      operationId: "createos.abandon",
      traceId: "createos.abandon",
      spaceId: "createos",
      userId: "createos",
      signal,
    };
    try {
      await this.client.request("DELETE", `/v1/sandboxes/${encodeURIComponent(id)}`, context);
    } catch (error) {
      if (!isSandboxNotFoundError(error)) throw error;
    }
  }

  /**
   * Create, pause, and resume return while the control plane is still transitioning.
   * Wait for a status CreateOS will not leave on its own and let the caller act on it.
   */
  private async waitUntilSettled(id: string, context: AdapterContext): Promise<CreateOSView> {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const current = await this.pollSandbox(id, context);
      if (current && !TRANSITIONAL_CREATEOS_STATUSES.has(current.status)) return current;
      await delay(1_000, undefined, { signal: context.signal });
    }
    throw new SandboxUnavailableError({ cause: new Error("CreateOS sandbox did not settle") });
  }

  /**
   * Bring an existing sandbox back to running, resuming it when paused or errored. Throws
   * SandboxNotFoundError when it can never run again, so the lifecycle replaces it from the
   * last checkpoint. A failed sandbox, or one whose resume ends in error, is deleted first:
   * it would otherwise keep counting against the account's sandbox cap.
   */
  private async ensureRunning(id: string, context: AdapterContext): Promise<void> {
    let current = await this.waitUntilSettled(id, context);
    if (current.status === "paused" || current.status === "error") {
      await this.client
        .postJson(`/v1/sandboxes/${encodeURIComponent(id)}/resume`, undefined, context)
        .catch((error: unknown) => {
          // Another caller resumed it first.
          if (!(error instanceof CreateOSHttpError && error.status === 409)) throw error;
        });
      current = await this.waitUntilSettled(id, context);
      if (current.status === "error") {
        await this.abandonSandbox(id);
        throw createosSandboxGone(id, "resume failed");
      }
    }
    if (current.status === "running") return;
    if (current.status === "failed") await this.abandonSandbox(id);
    if (GONE_CREATEOS_STATUSES.has(current.status)) throw createosSandboxGone(id, current.status);
    throw new Error(`CreateOS sandbox is ${current.status}`);
  }

  /** Returns undefined for a transient control-plane failure so the caller keeps polling. */
  private async pollSandbox(
    id: string,
    context: AdapterContext,
  ): Promise<CreateOSView | undefined> {
    try {
      return await this.client.getSandbox(id, context);
    } catch (error) {
      if (error instanceof CreateOSHttpError && isTransientCreateOSHttpStatus(error.status)) {
        return undefined;
      }
      throw error;
    }
  }

  private async getBytes(
    path: string,
    context: AdapterContext,
    accept: string,
    maxBytes = MAX_CREATEOS_SUCCESS_RESPONSE_BYTES,
  ): Promise<Uint8Array> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await this.client.request("GET", path, context, { accept });
        return await readCreateOSBody(response, maxBytes, context.signal);
      } catch (error) {
        if (
          attempt === 2 ||
          !(error instanceof CreateOSHttpError) ||
          !isTransientCreateOSHttpStatus(error.status)
        ) {
          throw error;
        }
        await delay(250 * (attempt + 1), undefined, { signal: context.signal });
      }
    }
    throw new Error("CreateOS byte request failed");
  }

  private async executeChecked(
    computer: ComputerRef,
    argv: string[],
    context: AdapterContext,
    timeoutMs = boundedSandboxCommandTimeoutMs(undefined),
  ) {
    const result = await this.client.runCommand(computer, { argv }, context, timeoutMs);
    if ((result.result?.exit_code ?? 1) !== 0) {
      throw new Error(result.result?.stderr || result.result?.error || "CreateOS command failed");
    }
  }
}

/**
 * CreateOS auto-pause is only a backstop: our sleep job checkpoints before it pauses, so
 * CreateOS must fire clearly after that job. Off when idle sleep is disabled, or when that
 * margin does not fit under CreateOS's maximum.
 */
function createosAutoPauseSeconds(): number | undefined {
  if (!computerIdleSleepEnabled()) return undefined;
  const idleSeconds = Math.ceil(sandboxIdleMs() / 1_000);
  const seconds = idleSeconds + Math.max(idleSeconds, 600);
  return seconds <= MAX_CREATEOS_AUTO_PAUSE_SECONDS ? seconds : undefined;
}

function isTimeoutAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function shouldSkipCreateOSWorkspaceFile(relative: string, isDirectory = false): boolean {
  if (relative === ".rakazo" || relative.startsWith(".rakazo/")) return true;
  return shouldSkipPortableWorkspaceFile(relative, isDirectory);
}

function isBrowserApplication(application: string): boolean {
  return /^(browser|chrome|google-chrome|google-chrome-stable|chromium|chromium-browser)$/i.test(
    application,
  );
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function isTransientCreateOSHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}
