import type {
  AdapterContext,
  CommandRequest,
  ComputerRef,
  UnreferencedMachineRecords,
} from "@rakazo/adapter-kit";
import { trimEndChars } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import { sandboxCommandArgv } from "../../../computers/sandbox/sandbox-command-environment.js";
import {
  isSandboxNotFoundError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { shellExportScript } from "../../../computers/sandbox/sandbox-shell-environment.js";
import { shellQuote, workspaceCwd } from "../../../computers/screens/computer-support.js";
import {
  parseCreateOSFailure,
  readCreateOSErrorBody,
  readCreateOSJson,
  sanitizeCreateOSDetail,
} from "./createos-response.js";

export const CREATEOS_WORKSPACE = "/home/desktop/rakazo-home";
const DEFAULT_CREATEOS_BASE_URL = "https://api.sb.createos.sh";
const CREATEOS_INGRESS_ZONE = "sb.createos.sh";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Sandbox id and the sub-resource after it, from a control-plane path. */
const CREATEOS_SANDBOX_PATH = /^\/v1\/sandboxes\/([^/?]+)([^?]*)/;

export interface CreateOSSandboxProviderOptions {
  apiKey: string;
  baseUrl?: string;
  shape?: string;
  rootfs?: string;
  fetch?: typeof fetch;
  unreferencedMachines?: UnreferencedMachineRecords;
}

export interface CreateOSView {
  id: string;
  status: string;
}

export interface CreateOSExecResponse {
  result?: {
    stdout?: string;
    stderr?: string;
    exit_code?: number;
    error?: string;
  };
}

export class CreateOSClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  private detail(text: string): string {
    return sanitizeCreateOSDetail(text, [
      this.options.apiKey,
      this.options.baseUrl ?? "",
      this.baseUrl,
    ]);
  }

  constructor(
    private readonly options: CreateOSSandboxProviderOptions,
    private readonly ensureRunning: (id: string, context: AdapterContext) => Promise<void>,
  ) {
    const baseUrl = options.baseUrl?.trim() || DEFAULT_CREATEOS_BASE_URL;
    this.baseUrl = trimEndChars(baseUrl, "/");
    assertSecureCreateOSBaseUrl(this.baseUrl);
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async runCommand(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
    timeoutMs: number,
  ): Promise<CreateOSExecResponse> {
    const cwd = request.outsideWorkspace
      ? "/tmp"
      : workspaceCwd(CREATEOS_WORKSPACE, request.cwd, ["/home/desktop"]);
    // Exec's env field only takes names declared when the sandbox was created, and command text
    // shows in `ps`, so the env travels on stdin. Loading it leaves `argv` with an empty stdin.
    const environment = shellExportScript(request.env ?? {});
    const command = [
      `mkdir -p ${shellQuote(cwd)}`,
      `cd ${shellQuote(cwd)}`,
      ...(environment ? ['eval "$(cat)"'] : []),
      sandboxCommandArgv(request).map(shellQuote).join(" "),
    ].join(" && ");
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
    return this.postJson<CreateOSExecResponse>(
      `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}/exec`,
      {
        cmd: "timeout",
        args: [`${seconds}s`, "bash", "-lc", command],
        ...(environment ? { stdin: environment } : {}),
      },
      context,
      timeoutMs + 5_000,
    );
  }

  async getSandbox(id: string, context: AdapterContext): Promise<CreateOSView> {
    return this.getJson<CreateOSView>(`/v1/sandboxes/${encodeURIComponent(id)}`, context);
  }

  getJson<T>(path: string, context: AdapterContext): Promise<T> {
    return this.requestJson<T>("GET", path, undefined, context);
  }

  postJson<T>(
    path: string,
    body: unknown,
    context: AdapterContext,
    timeoutMs?: number,
  ): Promise<T> {
    return this.requestJson<T>("POST", path, body, context, timeoutMs);
  }

  putJson<T>(path: string, body: unknown, context: AdapterContext): Promise<T> {
    return this.requestJson<T>("PUT", path, body, context);
  }

  async requestJson<T>(
    method: string,
    path: string,
    body: unknown,
    context: AdapterContext,
    timeoutMs?: number,
  ): Promise<T> {
    const response = await this.request(
      method,
      path,
      context,
      body === undefined
        ? { timeoutMs }
        : { body: JSON.stringify(body), contentType: "application/json", timeoutMs },
    );
    const payload = await readCreateOSJson<{ status?: string; data?: T; message?: string }>(
      response,
      context.signal,
    );
    if (payload.status === "success") {
      if (payload.data === undefined) throw new Error("CreateOS response did not include data");
      return payload.data as T;
    }
    if (payload.status && payload.status !== "success") {
      throw new Error(
        this.detail(
          payload.message ||
            (typeof payload.data === "string"
              ? payload.data
              : "CreateOS response was not successful"),
        ),
      );
    }
    if (payload.data !== undefined) return payload.data as T;
    throw new Error(this.detail(payload.message || "CreateOS response was not successful"));
  }

  /**
   * CreateOS answers 404 both for a sandbox that no longer exists and for one that is
   * paused or still starting. On a 404 inside a sandbox, look the sandbox up: resume it and
   * retry once, or report it gone only when that lookup also 404s.
   */
  async request(
    method: string,
    path: string,
    context: AdapterContext,
    init: CreateOSRequestInit = {},
  ): Promise<Response> {
    try {
      return await this.send(method, path, context, init);
    } catch (error) {
      const sandbox = isMissingCreateOSResource(error) ? CREATEOS_SANDBOX_PATH.exec(path) : null;
      if (!sandbox) throw error;
      const id = decodeURIComponent(sandbox[1] ?? "");
      const resource = sandbox[2] ?? "";
      if (!resource || resource === "/pause" || resource === "/resume") {
        throw createosSandboxGone(id, "not found", error);
      }
      await this.ensureRunning(id, context);
      try {
        return await this.send(method, path, context, init);
      } catch (retryError) {
        if (!isMissingCreateOSResource(retryError)) throw retryError;
        // The sandbox runs, so this is not sandbox loss. Keep CreateOS's "sandbox not found
        // or not running" wording out of the message, where shared gone checks would match it.
        throw new CreateOSHttpError(404, `${resource} is missing`, retryError.code, retryError);
      }
    }
  }

  private async send(
    method: string,
    path: string,
    context: AdapterContext,
    { body, contentType, timeoutMs = 30_000, accept }: CreateOSRequestInit,
  ): Promise<Response> {
    const url = new URL(path, `${this.baseUrl}/`);
    const headers = new Headers({
      "X-Api-Key": this.options.apiKey,
      ...(accept ? { Accept: accept } : {}),
      ...(contentType ? { "Content-Type": contentType } : {}),
    });
    const signal = deadlineSignal(timeoutMs, context.signal);
    const response = await this.fetchImpl(url, { method, headers, body, signal });
    if (!response.ok) {
      const failure = parseCreateOSFailure(await readCreateOSErrorBody(response, signal));
      throw new CreateOSHttpError(
        response.status,
        failure.detail ? this.detail(failure.detail) : response.statusText,
        failure.code,
      );
    }
    return response;
  }
}

interface CreateOSRequestInit {
  body?: BodyInit;
  contentType?: string;
  timeoutMs?: number;
  accept?: string;
}

/** A non-2xx control-plane response. `code` is the stable `data.code` of a JSend fail. */
export class CreateOSHttpError extends Error {
  override readonly name = "CreateOSHttpError";

  constructor(
    readonly status: number,
    detail: string,
    readonly code?: string,
    cause?: unknown,
  ) {
    super(`CreateOS request failed (${status})${detail ? `: ${detail}` : ""}`, { cause });
  }
}

/** Named so the shared isSandboxGoneError lets the lifecycle replace the sandbox. */
export function createosSandboxGone(id: string, reason: string, cause?: unknown): Error {
  return sandboxNotFoundError(`CreateOS sandbox ${id} is gone (${reason})`, { cause });
}

function assertSecureCreateOSBaseUrl(baseUrl: string): void {
  const { protocol, hostname } = new URL(baseUrl);
  if (protocol === "https:") return;
  if (protocol === "http:" && LOOPBACK_HOSTS.has(hostname)) return;
  throw new Error("CreateOS base URL must use https unless it points at loopback");
}

/** Once request() has ruled out a stopped sandbox, a 404 means a screen or file inside it is missing. */
export function isMissingCreateOSResource(error: unknown): error is CreateOSHttpError {
  return error instanceof CreateOSHttpError && error.status === 404;
}

export function ignoreMissingCreateOSResource(error: unknown): void {
  if (!isMissingCreateOSResource(error) && !isSandboxNotFoundError(error)) throw error;
}

export function isAllowedCreateOSScreenUrl(resolved: URL, baseUrl: string): boolean {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return false;
  }
  if (resolved.username || resolved.password) return false;
  if (resolved.protocol !== "https:" && resolved.protocol !== "http:") return false;
  if (
    resolved.protocol === "http:" &&
    (!LOOPBACK_HOSTS.has(resolved.hostname) || !LOOPBACK_HOSTS.has(base.hostname))
  ) {
    return false;
  }
  if (!isAllowedCreateOSScreenHost(resolved.hostname, base.hostname)) return false;
  if (LOOPBACK_HOSTS.has(resolved.hostname)) return true;
  if (resolved.protocol !== "https:") return false;
  if (resolved.port === "" || resolved.port === "443") return true;
  return resolved.hostname === base.hostname && resolved.port === base.port;
}

function isAllowedCreateOSScreenHost(hostname: string, baseHost: string): boolean {
  const host = hostname.toLowerCase();
  const base = baseHost.toLowerCase();
  if (host === base || host.endsWith(`.${base}`)) return true;
  if (base === "api.sb.createos.sh" || base.endsWith(`.${CREATEOS_INGRESS_ZONE}`)) {
    return host === CREATEOS_INGRESS_ZONE || host.endsWith(`.${CREATEOS_INGRESS_ZONE}`);
  }
  return false;
}
