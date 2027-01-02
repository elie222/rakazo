import type {
  AdapterContext,
  BrowserEgressRoute,
  CommandRequest,
  ComputerActionRequest,
  ComputerFileEntry,
  ComputerInput,
  ComputerObservation,
  ComputerRef,
  ControlLeaseRef,
  PageBrowserCommand,
  PageBrowserResult,
  PortableFile,
  ProcessEvent,
  SandboxProvider,
  ScreenRequest,
  ScreenSession,
  TerminalRequest,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import {
  INVALID_BROWSER_REQUEST,
  SandboxDamagedError,
  SandboxFileTooLargeError,
  SandboxRequestRejectedError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import { COMPUTER_UNRESPONSIVE_ERROR } from "@rakazo/contracts";
import {
  cancelResponseBody,
  deadlineSignal,
  errorCode,
  readErrorTextWithin,
  readResponseWithin,
  requestDeadline,
  withAbort,
} from "@rakazo/core";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { resolveSupervisorToken } from "@rakazo/core/node/secrets-guard";
import { getLogger, outgoingCorrelationHeaders } from "@rakazo/logging";
import { sandboxCommandArgv } from "../../../computers/sandbox/sandbox-command-environment.js";
import {
  isSandboxGoneError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { ComputerScreenUnavailableError } from "../../../computers/screens/computer-screens.js";
import {
  boundedComputerActions,
  clampRounded,
  computerObservation,
  normalizeWorkspacePath,
  workspaceCwd,
} from "../../../computers/screens/computer-support.js";
import { shouldSkipPortableWorkspaceFile } from "../../../storage/workspace-save-policy.js";

export const MAX_SANDBOX_ERROR_RESPONSE_BYTES = 8 * 1024;
export const MAX_SANDBOX_SUCCESS_RESPONSE_BYTES = 16 * 1024 * 1024;
export const SCREEN_RELEASE_TIMEOUT_MS = 8_000;
/** How long a computer gets to run a trivial health check. */
export const HEALTH_CHECK_TIMEOUT_MS = 10_000;
const HOME_UNWRITABLE = "unwritable";
const HOME_CHECK = ["/bin/sh", "-c", `test -w . || echo ${HOME_UNWRITABLE}`];
const SANDBOX_ERROR_RESPONSE_TIMEOUT_MS = 1_000;

function unwritableHome() {
  return new SandboxDamagedError({ cause: new Error("the computer cannot write its home folder") });
}

// Failures before a connection to the supervisor existed: the request never reached it.
const UNSENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function neverReachedSupervisor(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 3; depth += 1) {
    const code = errorCode(current);
    if (typeof code === "string" && UNSENT_CODES.has(code)) return true;
    current = current.cause;
  }
  return false;
}
const SANDBOX_SUCCESS_RESPONSE_TIMEOUT_MS = 30_000;

async function safeBody(res: Response, signal?: AbortSignal): Promise<string> {
  const text = await readErrorTextWithin(res, {
    maxBytes: MAX_SANDBOX_ERROR_RESPONSE_BYTES,
    timeoutMs: SANDBOX_ERROR_RESPONSE_TIMEOUT_MS,
    signal,
  });
  return text.slice(0, 200);
}

async function readSandboxJson<T>(
  res: Response,
  signal: AbortSignal,
  maxBytes = MAX_SANDBOX_SUCCESS_RESPONSE_BYTES,
): Promise<T> {
  const bytes = await readResponseWithin(res, {
    maxBytes,
    tooLargeMessage: `sandbox response exceeds ${maxBytes} bytes`,
    signal: deadlineSignal(SANDBOX_SUCCESS_RESPONSE_TIMEOUT_MS, signal),
  });
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

function encodedFileResponseLimit(maxBytes: number | undefined): number {
  if (maxBytes === undefined) return MAX_SANDBOX_SUCCESS_RESPONSE_BYTES;
  // An explicit file limit is already the caller's memory-safety contract.
  // Account for base64 expansion plus the small JSON envelope without applying
  // the generic response cap, which would reject valid files above ~12 MiB.
  return Math.ceil(maxBytes / 3) * 4 + 1024;
}

/** Named so the API's isSandboxGoneError recognizes it and clears the dead computer row. */
function sandboxGoneError(computer: ComputerRef): Error {
  return sandboxNotFoundError(`sandbox ${computer.id} is not running`);
}

export class DockerSandboxProvider implements SandboxProvider {
  private readonly supervisorToken: string;
  /**
   * Computers that left a command unanswered, checked before their next use. The value counts
   * stalls, so a check that started before a newer stall does not clear it.
   */
  private readonly unresponsive = new Map<string, number>();
  private stalls = 0;
  /** One check per computer, shared by every caller that needs it meanwhile. */
  private readonly healthChecks = new Map<string, Promise<void>>();

  constructor(
    private readonly supervisorUrl: string,
    supervisorToken?: string,
  ) {
    this.supervisorToken = supervisorToken ?? resolveSupervisorToken(process.env);
  }

  describe() {
    return {
      id: "docker",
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

  private url(path: string) {
    return `${this.supervisorUrl.replace(/\/$/, "")}${path}`;
  }

  /**
   * A request the supervisor never received means it is down or restarting, as it is for a
   * moment when a release replaces it: an outage that runs wait out, not a failed computer.
   */
  private async send(path: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(this.url(path), init);
    } catch (error) {
      if (neverReachedSupervisor(error)) throw new SandboxUnavailableError({ cause: error });
      throw error;
    }
  }

  private headers(context: AdapterContext, botId?: string) {
    return {
      authorization: `Bearer ${this.supervisorToken}`,
      "x-rakazo-space-id": context.spaceId,
      ...outgoingCorrelationHeaders(),
      ...(botId ? { "x-rakazo-bot-id": botId } : {}),
      ...(context.botId ? { "x-rakazo-screen-id": context.botId } : {}),
      ...(context.screenLeaseId ? { "x-rakazo-screen-lease-id": context.screenLeaseId } : {}),
      ...(context.cancelRunWork ? { "x-rakazo-cancel-run-work": "1" } : {}),
    };
  }

  async provision(
    request: { botId: string; homePath: string; timezone?: string; language?: string },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    const res = await this.send("/computers", {
      method: "POST",
      headers: { ...this.headers(context, request.botId), "content-type": "application/json" },
      body: JSON.stringify({
        botId: request.botId,
        homePath: request.homePath,
        spaceId: context.spaceId,
        timezone: request.timezone,
        language: request.language,
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      // Match team-screen style: regex on safeBody (already ≤200 chars), not JSON.parse.
      const limitError = detail.match(/Computer limit reached for space \(max: \d+\)/i)?.[0];
      if (res.status === 429 && limitError) {
        throw new Error(limitError);
      }
      throw new Error(`sandbox provision failed: ${res.status} ${detail}`.trim());
    }
    const body = await readSandboxJson<{ id: string; resumed?: boolean; started?: boolean }>(
      res,
      context.signal,
    );
    return {
      id: body.id,
      botId: request.botId,
      kind: "docker",
      providerRef: body.id,
      fresh: body.resumed !== true,
      ...(body.started === true ? { started: true } : {}),
    };
  }

  /** A command the computer never finished answering, unless the caller stopped waiting itself. */
  private unansweredCommand(computer: ComputerRef, error: unknown, callerSignal: AbortSignal) {
    if (callerSignal.aborted || error instanceof SandboxUnavailableError) return error;
    this.stalls += 1;
    this.unresponsive.set(computer.id, this.stalls);
    return new SandboxUnresponsiveError(COMPUTER_UNRESPONSIVE_ERROR, { cause: error });
  }

  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (computer.kind !== "docker") return false;
    return (await this.containerRunning(computer, context)) === true;
  }

  /**
   * A computer must be able to write its home folder before it is used: a container started
   * while the host could not see that folder runs with an empty one it cannot write. A computer
   * that left a command unanswered must also answer this one in time. One that fails either is
   * reported damaged, which has it stopped and started again.
   */
  async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    if (context.signal?.aborted) return withAbort(Promise.resolve(), context.signal);
    let check = this.healthChecks.get(computer.id);
    if (!check) {
      const started = this.unresponsive.has(computer.id)
        ? this.checkHealth(computer, context)
        : this.checkWritableHome(computer, context);
      check = started.finally(() => {
        if (this.healthChecks.get(computer.id) === check) this.healthChecks.delete(computer.id);
      });
      this.healthChecks.set(computer.id, check);
      // The check can fail after every caller has stopped waiting.
      void check.catch(() => undefined);
    }
    await withAbort(check, context.signal);
  }

  private async checkWritableHome(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const signal = AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS);
    if (!(await this.checkHome(computer, { ...context, signal })).writable) throw unwritableHome();
  }

  /** Runs on its own deadline, so one caller stopping does not decide the others' check. */
  private async checkHealth(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const stall = this.unresponsive.get(computer.id);
    const signal = AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS);
    let home: { ran: boolean; writable: boolean };
    try {
      home = await this.checkHome(computer, { ...context, signal });
    } catch (error) {
      // A supervisor that is down says nothing about the computer.
      if (isSandboxGoneError(error) || error instanceof SandboxUnavailableError) throw error;
      throw new SandboxDamagedError({ cause: error });
    }
    if (!home.writable) throw unwritableHome();
    if (!home.ran) throw new SandboxDamagedError();
    if (this.unresponsive.get(computer.id) === stall) this.unresponsive.delete(computer.id);
  }

  /**
   * Whether a command ran, and whether the home folder every command starts in can be written.
   * Only the command's own answer counts as unwritable; a command that could not run says nothing
   * about the folder.
   */
  private async checkHome(computer: ComputerRef, context: AdapterContext) {
    let code: number | undefined;
    let answer = "";
    for await (const event of this.execute(
      computer,
      { argv: HOME_CHECK, timeoutMs: HEALTH_CHECK_TIMEOUT_MS },
      context,
    )) {
      if (event.type === "exit") code = event.code;
      else if (event.type === "stdout") answer += event.data;
    }
    return { ran: code === 0, writable: code !== 0 || answer.trim() !== HOME_UNWRITABLE };
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    const timeoutMs = boundedSandboxCommandTimeoutMs(request.timeoutMs);
    // The supervisor enforces timeoutMs; this only ends a command it never answers for.
    const streamSignal = deadlineSignal(timeoutMs + 15_000, context.signal);
    const res = await this.send(`/computers/${computer.id}/exec`, {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        ...request,
        argv: sandboxCommandArgv(request),
        cwd: workspaceCwd("/home/rakazo", request.cwd),
        timeoutMs,
      }),
      signal: streamSignal,
    }).catch((error) => {
      throw this.unansweredCommand(computer, error, context.signal);
    });
    if (!res.ok) {
      cancelResponseBody(res);
      // A stopped container cannot run anything; report it gone so the computer is booted again.
      if ((await this.containerRunning(computer, context)) === false) {
        throw sandboxGoneError(computer);
      }
      yield { type: "stderr", data: `exec failed: ${res.status}` };
      yield { type: "exit", code: 1 };
      return;
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("ndjson")) {
      // The command may keep running after the first bytes (device-code logins).
      // Don't apply the short JSON body timeout.
      try {
        yield* readNdjsonProcessEvents(res, streamSignal);
      } catch (error) {
        throw this.unansweredCommand(computer, error, context.signal);
      }
      return;
    }
    const body = await readSandboxJson<{ stdout: string; stderr: string; code: number }>(
      res,
      context.signal,
    );
    // The supervisor answers a missing container with Docker's 404 as the command's stderr.
    if (body.code !== 0 && /no such container/i.test(body.stderr)) {
      throw sandboxGoneError(computer);
    }
    if (body.stdout) yield { type: "stdout", data: body.stdout };
    if (body.stderr) yield { type: "stderr", data: body.stderr };
    yield { type: "exit", code: body.code };
  }

  async configureBrowserEgress(
    computer: ComputerRef,
    route: BrowserEgressRoute,
    context: AdapterContext,
  ): Promise<boolean> {
    if (!context.screenLeaseId) return false;
    const signal = deadlineSignal(60_000, context.signal);
    const res = await this.send(`/computers/${computer.id}/browser-egress`, {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        relay: route.relay,
        hosts: route.hosts,
        ticket: route.ticket,
      }),
      signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, signal);
      if (res.status === 404) {
        if (
          detail.includes("computer not found") ||
          (await this.containerRunning(computer, context)) === false
        ) {
          throw sandboxGoneError(computer);
        }
        // An older supervisor that predates this endpoint leaves the browser on its default route.
        return false;
      }
      if ((await this.containerRunning(computer, context)) === false) {
        throw sandboxGoneError(computer);
      }
      throw new Error("Could not confirm the desktop browser route was installed.");
    }
    const body = await readSandboxJson<{ active?: boolean; operatorProxy?: boolean }>(res, signal);
    if (body.operatorProxy) {
      getLogger().warn("computer.browser_routing_operator_proxy", { kind: computer.kind });
      return false;
    }
    return body.active === true;
  }

  async pageBrowser(
    computer: ComputerRef,
    request: PageBrowserCommand,
    context: AdapterContext,
  ): Promise<PageBrowserResult> {
    const res = await fetch(this.url(`/computers/${computer.id}/browser`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify(request),
      redirect: "error",
      signal: context.signal,
    });
    if (!res.ok) {
      // Only the supervisor's own refusal of a malformed request proves nothing ran.
      if (res.status === 400) {
        const refused = await readSandboxJson<{ code?: unknown }>(res, context.signal, 4096).catch(
          () => undefined,
        );
        if (refused?.code === INVALID_BROWSER_REQUEST) throw new SandboxRequestRejectedError();
      }
      throw new Error(`page browser failed: ${res.status}`);
    }
    return readSandboxJson<PageBrowserResult>(res, context.signal, 512 * 1024);
  }

  async configureBrowserEgress(
    computer: ComputerRef,
    route: BrowserEgressRoute,
    context: AdapterContext,
  ): Promise<boolean> {
    if (!context.screenLeaseId) return false;
    const res = await fetch(this.url(`/computers/${computer.id}/browser-egress`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify(route),
      redirect: "error",
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      if (/no such container/i.test(detail)) throw sandboxGoneError(computer);
      throw new Error(`sandbox browser egress failed: ${res.status} ${detail}`.trim());
    }
    const body = await readSandboxJson<{ installed?: unknown }>(res, context.signal, 4096);
    return body.installed === true;
  }

  async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    if (request.interactive && !request.controlToken) {
      throw new Error("interactive screen requires a control token");
    }
    const res = await fetch(this.url(`/computers/${computer.id}/screen-mode`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        interactive: request.interactive === true,
        controlToken: request.controlToken,
        revokeControl: false,
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      throwIfScreensFull(detail);
      // A container that stopped under a "running" row (host reboot, docker stop) has no
      // screen to show; report it gone so the caller offers a boot instead of a blank error.
      if ((await this.containerRunning(computer, context)) === false) {
        throw sandboxGoneError(computer);
      }
      if (request.interactive) {
        throw new Error(`sandbox screen mode failed: ${res.status} ${detail}`.trim());
      }
      return { url: null, mimeType: "text/html", close: async () => undefined };
    }
    const body = await readSandboxJson<{ screenUrl?: string }>(res, context.signal);
    if (request.interactive && !body.screenUrl) {
      throw new Error("control screen failed to start");
    }
    return {
      url: body.screenUrl ?? this.url(`/computers/${computer.id}/screen`),
      mimeType: "text/html",
      close: async () => undefined,
    };
  }

  async connectTerminal(computer: ComputerRef, request: TerminalRequest, context: AdapterContext) {
    const res = await fetch(this.url(`/computers/${computer.id}/terminal`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({ controlToken: request.controlToken, cwd: request.cwd ?? "" }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      throw new Error(`sandbox terminal failed: ${res.status} ${detail}`.trim());
    }
    const body = await readSandboxJson<{ terminalUrl: string }>(res, context.signal);
    return { url: body.terminalUrl };
  }

  async setScreenControl(
    computer: ComputerRef,
    interactive: boolean,
    context: AdapterContext,
    controlToken?: string,
  ) {
    const res = await fetch(this.url(`/computers/${computer.id}/screen-mode`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({ interactive, controlToken }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      // A deleted Docker container is reported by the supervisor as a 400
      // containing Docker's 404. Preserve the gone signal so lease cleanup can
      // clear the stale providerRef instead of retrying the same dead container.
      if (/no such container/i.test(detail)) throw sandboxGoneError(computer);
      throwIfScreensFull(detail);
      if ((await this.containerRunning(computer, context)) === false) {
        // The screen died with its container: a revoke has nothing left to release, while
        // an interactive grant needs the computer booted first.
        if (!interactive) return;
        throw sandboxGoneError(computer);
      }
      throw new Error(`sandbox screen mode failed: ${res.status} ${detail}`.trim());
    }
  }

  /**
   * The supervisor's view of the container, or null when it cannot say. Only a successful
   * inspection counts: the supervisor answers 404 for any lookup failure, so that and transport
   * errors leave the caller on its previous behaviour rather than starting a recovery.
   */
  private async containerRunning(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<boolean | null> {
    try {
      const res = await fetch(this.url(`/computers/${computer.id}`), {
        method: "GET",
        headers: this.headers(context, computer.botId),
        signal: context.signal,
      });
      if (!res.ok) {
        cancelResponseBody(res);
        return null;
      }
      const body = await readSandboxJson<{ running?: boolean }>(res, context.signal);
      return body.running === true;
    } catch (error) {
      if (context.signal.aborted) throw error;
      return null;
    }
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    lease: ControlLeaseRef,
    context: AdapterContext,
  ): Promise<void> {
    const res = await fetch(this.url(`/computers/${computer.id}/input`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({ input, leaseId: lease.leaseId }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      throwIfScreensFull(detail);
      throw new Error(`sandbox input failed: ${res.status} ${detail}`.trim());
    }
  }

  async observe(computer: ComputerRef, context: AdapterContext): Promise<ComputerObservation> {
    const res = await fetch(this.url(`/computers/${computer.id}/observe`), {
      method: "POST",
      headers: this.headers(context, computer.botId),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      throwIfScreensFull(detail);
      throw new Error(`sandbox observation failed: ${res.status} ${detail}`.trim());
    }
    const body = await readSandboxJson<{
      image: string;
      mimeType: "image/png" | "image/jpeg";
      width: number;
      height: number;
      cursor?: { x: number; y: number };
      activeWindow?: { id: string; title?: string };
    }>(res, context.signal);
    return computerObservation(Uint8Array.from(Buffer.from(body.image, "base64")), {
      mimeType: body.mimeType,
      width: body.width,
      height: body.height,
      cursor: body.cursor,
      activeWindow: body.activeWindow,
    });
  }

  async act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    const actions = boundedComputerActions(request.actions);
    const res = await fetch(this.url(`/computers/${computer.id}/actions`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        actions,
        observe: request.observe,
        settleMs: clampRounded(request.settleMs ?? 0, 0, 5_000),
      }),
      signal: context.signal,
    });
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      throwIfScreensFull(detail);
      throw new Error(`sandbox action failed: ${res.status} ${detail}`.trim());
    }
    const body = await readSandboxJson<{
      completed: number;
      observation?: {
        image: string;
        mimeType: "image/png" | "image/jpeg";
        width: number;
        height: number;
        cursor?: { x: number; y: number };
        activeWindow?: { id: string; title?: string };
      };
    }>(res, context.signal);
    return {
      completed: body.completed,
      ...(body.observation
        ? {
            observation: computerObservation(
              Uint8Array.from(Buffer.from(body.observation.image, "base64")),
              body.observation,
            ),
          }
        : {}),
    };
  }

  async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const path = normalizeWorkspacePath(directory);
    const res = await fetch(
      this.url(`/computers/${computer.id}/files?path=${encodeURIComponent(path)}&mode=list`),
      { headers: this.headers(context, computer.botId), signal: context.signal },
    );
    if (!res.ok) throw new Error(`sandbox file listing failed: ${res.status}`);
    return readSandboxJson<ComputerFileEntry[]>(res, context.signal);
  }

  async readFile(
    computer: ComputerRef,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    const path = normalizeWorkspacePath(filePath);
    const maxBytes = options?.maxBytes;
    const res = await fetch(
      this.url(
        `/computers/${computer.id}/files?path=${encodeURIComponent(path)}&mode=read${maxBytes === undefined ? "" : `&maxBytes=${maxBytes}`}`,
      ),
      { headers: this.headers(context, computer.botId), signal: context.signal },
    );
    if (!res.ok) {
      const detail = await safeBody(res, context.signal);
      if (res.status === 413 && maxBytes !== undefined)
        throw new SandboxFileTooLargeError(maxBytes);
      throw new Error(`sandbox file read failed: ${res.status} ${detail}`.trim());
    }
    const body = await readSandboxJson<{ content: string }>(
      res,
      context.signal,
      encodedFileResponseLimit(maxBytes),
    );
    return Uint8Array.from(Buffer.from(body.content, "base64"));
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    const res = await fetch(this.url(`/computers/${computer.id}/files`), {
      method: "POST",
      headers: { ...this.headers(context, computer.botId), "content-type": "application/json" },
      body: JSON.stringify({
        path: normalizeWorkspacePath(file.path),
        content: Buffer.from(file.content).toString("base64"),
        executable: file.executable === true,
      }),
      signal: context.signal,
    });
    if (!res.ok) throw new Error(`sandbox file write failed: ${res.status}`);
  }

  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ) {
    yield* this.walkWorkspace(computer, context, limits);
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ) {
    for await (const file of files) {
      if (shouldSkipPortableWorkspaceFile(file.path)) continue;
      await this.writeFile(computer, file, context);
    }
  }

  async snapshot(computer: ComputerRef, _context: AdapterContext) {
    return { id: `docker-snap-${computer.id}`, createdAt: new Date().toISOString() };
  }

  async releaseScreen(computer: ComputerRef, context: AdapterContext): Promise<void> {
    if (!context.botId) return;
    // Run cancellation must not skip cleanup, but cleanup still needs its own deadline.
    const deadline = requestDeadline(SCREEN_RELEASE_TIMEOUT_MS, "sandbox screen release timed out");
    try {
      const res = await withAbort(
        fetch(this.url(`/computers/${computer.id}/screen`), {
          method: "DELETE",
          headers: {
            ...this.headers(context, computer.botId),
            ...(context.keepScreenWarm && !context.cancelRunWork && !context.signal.aborted
              ? { "x-rakazo-preserve-screen": "1" }
              : {}),
            ...(context.browserEgressActive ? { "x-rakazo-browser-egress-active": "1" } : {}),
          },
          signal: deadline.signal,
        }),
        deadline.signal,
      );
      if (res.ok) return;
      const body = await safeBody(res, deadline.signal);
      // 404 is only an already-missing computer. A teardown failure, including
      // one wrongly labeled 404, must stay a release failure.
      if (res.status === 404 && body.includes("computer not found")) return;
      throw new Error(`sandbox screen release failed: ${res.status} ${body}`.trim());
    } finally {
      deadline.dispose();
    }
  }

  async stop(
    computer: ComputerRef,
    context: AdapterContext,
    options?: { discardUnsaved?: boolean },
  ): Promise<void> {
    const res = await fetch(this.url(`/computers/${computer.id}/stop`), {
      method: "POST",
      headers: {
        ...this.headers(context, computer.botId),
        ...(options?.discardUnsaved ? { "x-rakazo-discard-unsaved": "1" } : {}),
      },
      signal: context.signal,
    });
    if (res.ok || res.status === 404) this.unresponsive.delete(computer.id);
    // 404 means the supervisor no longer has the container, which is the state we want.
    if (!res.ok && res.status !== 404) {
      throw new Error(
        `sandbox stop failed: ${res.status} ${await safeBody(res, context.signal)}`.trim(),
      );
    }
  }

  async destroy(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const res = await fetch(this.url(`/computers/${computer.id}`), {
      method: "DELETE",
      headers: this.headers(context, computer.botId),
      signal: context.signal,
    });
    if (res.ok || res.status === 404) this.unresponsive.delete(computer.id);
    if (res.ok) return;
    const body = await safeBody(res, context.signal);
    // Only the supervisor's missing-computer answer means already deleted.
    if (res.status === 404 && body.includes("computer not found")) return;
    throw new Error(`sandbox destroy failed: ${res.status} ${body}`.trim());
  }

  /** Every file the export keeps, in walk order. */
  private async *listWorkspace(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): AsyncIterable<ComputerFileEntry> {
    const entries = (await this.listFiles(computer, directory, context)).filter(
      (entry) => !shouldSkipPortableWorkspaceFile(entry.path, entry.kind === "dir"),
    );
    for (const entry of entries) {
      if (entry.kind === "dir") yield* this.listWorkspace(computer, entry.path, context);
      else yield entry;
    }
  }

  // Each listing and read is a command in the container, so with `limits` a home over them is
  // refused from the listing alone instead of after copying gigabytes the save then throws away.
  // The held listing is bounded by `maxFiles`; an export without limits streams as it lists.
  private async *walkWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits: WorkspaceExportLimits | undefined,
  ): AsyncIterable<PortableFile> {
    const listing = this.listWorkspace(computer, "", context);
    if (!limits) {
      yield* this.readWorkspaceFiles(computer, listing, context);
      return;
    }
    const files: ComputerFileEntry[] = [];
    let bytes = 0;
    for await (const file of listing) {
      files.push(file);
      bytes += file.size;
      if (files.length > limits.maxFiles) throw new WorkspaceTooLargeError("files");
      if (bytes > limits.maxBytes) throw new WorkspaceTooLargeError("bytes");
    }
    yield* this.readWorkspaceFiles(computer, files, context);
  }

  private async *readWorkspaceFiles(
    computer: ComputerRef,
    files: AsyncIterable<ComputerFileEntry> | Iterable<ComputerFileEntry>,
    context: AdapterContext,
  ): AsyncIterable<PortableFile> {
    const read = (batch: ComputerFileEntry[]) =>
      Promise.all(
        batch.map(async (file) => ({
          path: file.path,
          content: await this.readFile(computer, file.path, context),
          executable: file.executable,
        })),
      );
    let batch: ComputerFileEntry[] = [];
    for await (const file of files) {
      batch.push(file);
      if (batch.length < 8) continue;
      yield* await read(batch);
      batch = [];
    }
    yield* await read(batch);
  }
}

async function* readNdjsonProcessEvents(
  res: Response,
  signal: AbortSignal,
): AsyncIterable<ProcessEvent> {
  const reader = res.body?.getReader();
  if (!reader) {
    yield { type: "stderr", data: "exec failed: empty response\n" };
    yield { type: "exit", code: 1 };
    return;
  }
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  let sawExit = false;
  try {
    while (!sawExit) {
      if (signal.aborted) throw signal.reason ?? new Error("command aborted");
      const { done, value } = await withAbort(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_SANDBOX_SUCCESS_RESPONSE_BYTES) {
        yield { type: "stderr", data: "exec failed: response too large\n" };
        yield { type: "exit", code: 1 };
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      const parsed = takeProcessLines(buffer);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        if (event.type === "exit") sawExit = true;
        yield event;
      }
    }
    buffer += decoder.decode();
    if (!sawExit && buffer.trim()) {
      const parsed = takeProcessLines(`${buffer}\n`);
      for (const event of parsed.events) {
        if (event.type === "exit") sawExit = true;
        yield event;
      }
    }
    if (!sawExit) yield { type: "exit", code: 1 };
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function takeProcessLines(buffer: string): { events: ProcessEvent[]; rest: string } {
  const lines = buffer.split("\n");
  const rest = lines.pop() ?? "";
  const events: ProcessEvent[] = [];
  for (const line of lines) {
    const event = parseProcessLine(line);
    if (event) events.push(event);
  }
  return { events, rest };
}

function parseProcessLine(line: string): ProcessEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { type: "stderr", data: `${trimmed}\n` };
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as { type?: unknown; data?: unknown; code?: unknown };
  if (record.type === "stdout" && typeof record.data === "string") {
    return { type: "stdout", data: record.data };
  }
  if (record.type === "stderr" && typeof record.data === "string") {
    return { type: "stderr", data: record.data };
  }
  if (record.type === "exit" && typeof record.code === "number" && Number.isFinite(record.code)) {
    return { type: "exit", code: record.code };
  }
  return undefined;
}

/** The supervisor refuses a screen with this text when a Team Computer has reached its screen cap. */
function throwIfScreensFull(detail: string): void {
  if (!/cannot allocate another screen/i.test(detail)) return;
  const limit = /\(limit (\d+)\)/i.exec(detail)?.[1];
  throw new ComputerScreenUnavailableError(limit ? Number(limit) : null);
}
