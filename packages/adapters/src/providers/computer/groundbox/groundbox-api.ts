import { SandboxRateLimitError } from "@rakazo/adapter-kit";
import { cancelResponseBody, deadlineSignal, parseRetryAfter, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import {
  isSandboxNotFoundError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { readBodyCapped } from "../../../web/web-ssrf.js";

export const GROUNDBOX_API_URL = "https://api.groundbox.dev/v1";
const REQUEST_TIMEOUT_MS = 30_000;
/** A refusal's body only names it; a long call's deadline must not hold the caller for it. */
const ERROR_BODY_TIMEOUT_MS = 5_000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
/** Groundbox ends a command after an hour, whatever it is asked for. */
export const GROUNDBOX_MAX_EXEC_SECONDS = 3_600;
/** How long past the command's own timeout the request may stay open before the adapter ends it. */
const EXEC_GRACE_MS = 30_000;
/** One PUT carries a file of up to 32 MiB; a bigger one goes up in parts. */
const FILE_PART_BYTES = 16 * 1024 * 1024;
const FILE_REQUEST_MAX_BYTES = 32 * 1024 * 1024;
const FILE_TIMEOUT_MS = 15 * 60_000;

export type GroundboxFetch = (input: string, init: RequestInit) => Promise<Response>;
/** An API key, or an account's signed-in key, read each time it is sent. */
export type GroundboxCredential = string | (() => Promise<string>);

/** The statuses the adapter acts on. Any other is on its way to one of these. */
export const RUNNING = "running";
/** No VM, memory kept: resume brings it back. */
export const PAUSED = "paused";
/** No VM, disk kept: start brings it back. */
export const SHUT_DOWN = "shut_down";
/** Over for good: nothing brings the sandbox back. */
const ENDED = new Set(["stopped", "failed"]);

const Sandbox = z.object({
  id: z.string().min(1),
  status: z.string(),
  cpus: z.number().int(),
  memory_gb: z.number().int(),
});
export type GroundboxSandbox = z.infer<typeof Sandbox>;
const ExecReply = z.object({
  exit_code: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
  timed_out: z.boolean().default(false),
});
const ErrorReply = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
    details: z
      .object({
        limit: z.string().optional(),
        max_sandbox_minutes: z.number().int().positive().optional(),
      })
      // Details it cannot read never cost the code.
      .optional()
      .catch(undefined),
  }),
});

/** A refusal from the Groundbox API: its status and error code, never its message. */
export class GroundboxApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    /** A 404 about a path inside the sandbox, not about the sandbox. */
    readonly missingFile = false,
    /** On a `trial_limit`: which limit, and the longest a sandbox may live when that is it. */
    readonly trial: { limit?: string; maxSandboxMinutes?: number } = {},
  ) {
    super(message);
    this.name = "GroundboxApiError";
  }
}

export interface CreateSandbox {
  cpus: number;
  memoryGb: number;
  metadata: Record<string, string>;
  /** Minutes until Groundbox pauses it; defaults to 30 days. */
  timeoutMinutes?: number;
}

export interface ExecOptions {
  /** Run with no shell: the first entry is the program. */
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** How a command ended, or that the caller's signal stopped it. */
export type ExecOutcome =
  | { exitCode: number; stdout: string; stderr: string; timedOut: boolean }
  | { aborted: true };

/** The sandbox calls a computer makes, over Groundbox's REST API with the account's key. */
export class GroundboxApi {
  private readonly origin: string;
  /** The key last sent: a signed-in account's can change when it signs in again. */
  private current: string | undefined;

  constructor(
    private readonly credential: GroundboxCredential,
    apiUrl: string | undefined,
    private readonly fetchImpl: GroundboxFetch = (input, init) => fetch(input, init),
  ) {
    this.origin = (apiUrl?.trim() || GROUNDBOX_API_URL).replace(/\/+$/, "");
  }

  /**
   * The authenticated tunnel the screen proxy opens to a port inside the sandbox: one TCP
   * connection carried over a WebSocket, so no port is published.
   */
  async tunnel(id: string) {
    await this.key();
    const api = this;
    return {
      url: (port: number) => `${this.origin.replace(/^http/, "ws")}${sandboxPath(id)}/tcp/${port}`,
      // Read at each screen or terminal connection, so a kept handle sends the current key.
      get headers() {
        return { authorization: `Bearer ${api.current}` };
      },
    };
  }

  /** The key to send. A caller that gives up stops waiting for a signed-in key; its loading goes on for others. */
  private async key(signal?: AbortSignal): Promise<string> {
    const loading =
      typeof this.credential === "string" ? Promise.resolve(this.credential) : this.credential();
    const key = await (signal ? withAbort(loading, signal) : loading);
    this.current = key;
    return key;
  }

  async create(spec: CreateSandbox, signal?: AbortSignal): Promise<GroundboxSandbox> {
    return this.json("POST", "/sandboxes", Sandbox, {
      body: {
        cpus: spec.cpus,
        memory_gb: spec.memoryGb,
        metadata: spec.metadata,
        // Rakazo pauses idle computers itself. A computer it keeps running pauses after 30 days,
        // where Groundbox's default would delete it.
        timeout_minutes: spec.timeoutMinutes ?? 30 * 24 * 60,
        on_timeout: "pause",
      },
      signal,
    });
  }

  /** The sandbox, or a `SandboxNotFoundError` once Groundbox has ended it. */
  async sandbox(id: string, signal?: AbortSignal): Promise<GroundboxSandbox> {
    const sandbox = await this.sandboxCall("GET", id, "", signal);
    if (ENDED.has(sandbox.status)) throw sandboxNotFoundError(`Groundbox sandbox ${id} not found`);
    return sandbox;
  }

  async pause(id: string, signal?: AbortSignal): Promise<void> {
    await this.sandboxCall("POST", id, "/pause", signal);
  }

  async resume(id: string, signal?: AbortSignal): Promise<void> {
    await this.sandboxCall("POST", id, "/resume", signal);
  }

  async start(id: string, signal?: AbortSignal): Promise<void> {
    await this.sandboxCall("POST", id, "/start", signal);
  }

  /** False when the sandbox was already gone. */
  async delete(id: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.sandboxCall("DELETE", id, "", signal);
      return true;
    } catch (error) {
      if (isSandboxNotFoundError(error)) return false;
      throw error;
    }
  }

  /**
   * Runs `argv` and returns its output. Groundbox kills a command whose caller hung up, so
   * aborting the request stops it.
   */
  async exec(id: string, options: ExecOptions): Promise<ExecOutcome> {
    const timeoutSeconds = Math.min(
      GROUNDBOX_MAX_EXEC_SECONDS,
      Math.max(1, Math.ceil(options.timeoutMs / 1_000)),
    );
    const signal = deadlineSignal(timeoutSeconds * 1_000 + EXEC_GRACE_MS, options.signal);
    try {
      const reply = await this.json("POST", `${sandboxPath(id)}/exec`, ExecReply, {
        body: {
          args: options.argv,
          timeout_s: timeoutSeconds,
          ...(options.cwd && { cwd: options.cwd }),
          ...(options.env && Object.keys(options.env).length && { env: options.env }),
        },
        signal,
        timeoutMs: false,
      });
      return {
        exitCode: reply.exit_code,
        stdout: reply.stdout,
        stderr: reply.stderr,
        timedOut: reply.timed_out,
      };
    } catch (error) {
      if (options.signal?.aborted) return { aborted: true };
      throw sandboxGone(error, id);
    }
  }

  /** The file's bytes; a missing file is an error that names it, not a missing sandbox. */
  async readFile(id: string, path: string, maxBytes: number, signal?: AbortSignal) {
    const deadline = deadlineSignal(FILE_TIMEOUT_MS, signal);
    const response = await this.send("GET", `${sandboxPath(id)}/files?${query({ path })}`, {
      signal: deadline,
      accept: "application/octet-stream",
    }).catch(async (error) => {
      throw await this.fileError(error, id, path, signal);
    });
    return readBodyCapped(response, maxBytes, deadline);
  }

  /** Writes the whole file, in parts past one request's limit; the file appears whole at the end. */
  async writeFile(id: string, path: string, data: Uint8Array<ArrayBuffer>, signal?: AbortSignal) {
    const deadline = deadlineSignal(FILE_TIMEOUT_MS, signal);
    const put = (bytes: Uint8Array<ArrayBuffer>, params: Record<string, string>) =>
      this.send("PUT", `${sandboxPath(id)}/files?${query({ path, ...params })}`, {
        body: bytes,
        signal: deadline,
      })
        .then(cancelResponseBody)
        .catch(async (error) => {
          throw await this.fileError(error, id, path, signal);
        });
    if (data.byteLength <= FILE_REQUEST_MAX_BYTES) return put(data, {});
    for (let offset = 0; offset < data.byteLength; offset += FILE_PART_BYTES) {
      await put(data.subarray(offset, offset + FILE_PART_BYTES), {
        offset: String(offset),
        total_bytes: String(data.byteLength),
      });
    }
  }

  /**
   * A missing file answers 404 too. Only a 404 Groundbox names as a missing file, or one about
   * a sandbox that is still there, is about the path; otherwise the sandbox is gone.
   */
  private async fileError(error: unknown, id: string, path: string, signal?: AbortSignal) {
    if (!(error instanceof GroundboxApiError) || error.status !== 404) return error;
    const missing = () => new Error(`no such file: ${path}`, { cause: error });
    if (error.missingFile) return missing();
    try {
      await this.sandbox(id, signal);
      return missing();
    } catch (lookup) {
      return isSandboxNotFoundError(lookup) ? lookup : error;
    }
  }

  private async sandboxCall(method: string, id: string, action: string, signal?: AbortSignal) {
    try {
      return await this.json(method, `${sandboxPath(id)}${action}`, Sandbox, { signal });
    } catch (error) {
      throw sandboxGone(error, id);
    }
  }

  private async json<T>(
    method: string,
    path: string,
    schema: z.ZodType<T>,
    options: { body?: unknown; signal?: AbortSignal; timeoutMs?: false },
  ): Promise<T> {
    const signal =
      options.timeoutMs === false
        ? options.signal
        : deadlineSignal(REQUEST_TIMEOUT_MS, options.signal);
    const response = await this.send(method, path, {
      ...(options.body !== undefined && { json: options.body }),
      signal,
    });
    const bytes = await readBodyCapped(response, MAX_JSON_BYTES, signal);
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Error("Invalid Groundbox API response");
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new Error("Invalid Groundbox API response");
    return parsed.data;
  }

  private async send(
    method: string,
    path: string,
    options: {
      json?: unknown;
      body?: Uint8Array<ArrayBuffer>;
      signal?: AbortSignal;
      accept?: string;
    },
  ): Promise<Response> {
    const key = await this.key(options.signal);
    const response = await this.fetchImpl(`${this.origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        accept: options.accept ?? "application/json",
        ...(options.json !== undefined && { "content-type": "application/json" }),
        ...(options.body !== undefined && { "content-type": "application/octet-stream" }),
      },
      ...(options.json !== undefined && { body: JSON.stringify(options.json) }),
      ...(options.body !== undefined && { body: options.body }),
      redirect: "error",
      signal: options.signal,
    });
    if (response.ok) return response;
    if (response.status === 429) {
      cancelResponseBody(response);
      throw new SandboxRateLimitError({
        retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
      });
    }
    throw await apiError(response, options.signal);
  }
}

function sandboxPath(id: string) {
  return `/sandboxes/${encodeURIComponent(id)}`;
}

function query(params: Record<string, string>) {
  return new URLSearchParams(params).toString();
}

/** Keeps the status and Groundbox's error code; its message can echo request details. */
async function apiError(response: Response, signal?: AbortSignal): Promise<GroundboxApiError> {
  // The status alone still says what failed.
  const reply = await bestEffort(
    "read a Groundbox error reply",
    readBodyCapped(response, 64 * 1024, deadlineSignal(ERROR_BODY_TIMEOUT_MS, signal)).then(
      (bytes) => ErrorReply.parse(JSON.parse(new TextDecoder().decode(bytes))).error,
    ),
  );
  const code = reply?.code;
  const safeCode = code && /^[a-z_]{1,64}$/.test(code) ? code : undefined;
  const limit = safeCode === "trial_limit" ? reply?.details?.limit : undefined;
  return new GroundboxApiError(
    response.status,
    safeCode,
    refusalMessage(response.status, safeCode, limit),
    response.status === 404 && /^No such file/.test(reply?.message ?? ""),
    { limit, maxSandboxMinutes: reply?.details?.max_sandbox_minutes },
  );
}

/** What a person can do about a refusal. Groundbox's own message is never shown: it can echo the request. */
function refusalMessage(status: number, code: string | undefined, limit: string | undefined) {
  if (code === "trial_credit_exhausted")
    return "The Groundbox account's free credit is used up. Add a card at groundbox.dev to keep using its computers";
  if (code === "trial_limit" && limit === "sandbox_lifetime")
    return "This Groundbox computer has run as long as free credit allows. Add a card at groundbox.dev to keep it";
  if (code === "trial_limit")
    return "Groundbox starts computers this size only once the team has a card on file";
  return `Groundbox API request failed (${status}${code ? ` ${code}` : ""})`;
}

/** A 404 on a call about the sandbox itself means Groundbox no longer has it. */
function sandboxGone(error: unknown, id: string) {
  return error instanceof GroundboxApiError && error.status === 404
    ? sandboxNotFoundError(`Groundbox sandbox ${id} not found`, { cause: error })
    : error;
}
