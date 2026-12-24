import {
  SandboxProviderAccountError,
  SandboxRateLimitError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import { deadlineSignal, retry } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import {
  isSandboxGoneError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { readBodyCapped } from "../../../web/web-ssrf.js";

const API_ORIGIN = "https://api.pc.place";
const REQUEST_TIMEOUT_MS = 30_000;
/** Pause, start and delete wait for the VM; Node's fetch gives up on a reply after 300 s. */
const LIFECYCLE_TIMEOUT_MS = 290_000;
const UPLOAD_TIMEOUT_MS = 15 * 60_000;
const ERROR_BODY_TIMEOUT_MS = 5_000;
/** An exec reply carries at most 1 MiB of stdout and of stderr, as JSON strings. */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** The exec endpoint's own limit on one command's run time. */
const PCPLACE_MAX_EXEC_SECONDS = 600;
/** How long past an exec's own timeout its request may stay open. */
const EXEC_GRACE_MS = 30_000;
/** Right after a PC starts, its VM agent takes a few seconds before it runs commands. */
const AGENT_STARTING = /VM agent isn't currently running/i;
const AGENT_WAIT_ATTEMPTS = 30;
const AGENT_WAIT_MS = 2_000;

export type PcplaceFetch = (input: string, init: RequestInit) => Promise<Response>;

/** The states the API reports; a PC being made answers `creating`, one that could not be `failed`. */
export const PC_RUNNING = "running";
export const PC_PAUSED = "paused";
export const PC_FAILED = "failed";
export const PC_CREATING = "creating";

const View = z.object({
  name: z.string().min(1),
  state: z.string(),
  size: z.string().nullish(),
  desktop: z.string().nullish(),
  host_name: z.string().nullish(),
});
export type PcplaceView = z.infer<typeof View>;
const ExecReply = z.object({
  exit_code: z.number().int().nullable(),
  timed_out: z.boolean().catch(false),
  stdout: z.string().catch(""),
  stderr: z.string().catch(""),
});
const Accepted = z.object({});
const ErrorReply = z.object({ error: z.string().optional() });

/** A refusal from the PC Place API: its status, never its body, which can echo request details. */
class PcplaceApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PcplaceApiError";
  }
}

interface PcplaceExec {
  command: string;
  /** Given to the command on its standard input. */
  stdin?: string;
  timeoutSeconds: number;
  signal?: AbortSignal;
}

interface PcplaceExecResult {
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

class AgentStartingError extends Error {
  constructor() {
    super("PC Place computer's VM agent is still starting");
    this.name = "AgentStartingError";
  }
}

/** The PC Place calls a computer makes, over the REST API with the account's token. */
export class PcplaceApi {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: PcplaceFetch = (input, init) => fetch(input, init),
  ) {}

  /** The PC, or a `SandboxNotFoundError` once the account no longer has it. */
  async get(name: string, signal?: AbortSignal): Promise<PcplaceView> {
    return this.pcCall("GET", name, "", View, { signal });
  }

  /** Starts making a PC; it is running about 40 seconds later. */
  async create(name: string, size: string, signal?: AbortSignal): Promise<PcplaceView> {
    return this.json("POST", "/v1/pcs", View, { body: { name, size }, signal });
  }

  /** Pause keeps the PC's memory and disk; it bills for its disk only. */
  async pause(name: string, signal?: AbortSignal): Promise<void> {
    await this.pcCall("POST", name, "/pause", View, {
      body: {},
      signal,
      timeoutMs: LIFECYCLE_TIMEOUT_MS,
    });
  }

  async start(name: string, signal?: AbortSignal): Promise<void> {
    await this.pcCall("POST", name, "/start", View, {
      body: {},
      signal,
      timeoutMs: LIFECYCLE_TIMEOUT_MS,
    });
  }

  /** False when the PC was already gone. A PC still being made refuses (409) until it is up. */
  async destroy(name: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.json("DELETE", pcPath(name), Accepted, {
        signal,
        timeoutMs: LIFECYCLE_TIMEOUT_MS,
      });
      return true;
    } catch (error) {
      if (error instanceof PcplaceApiError && error.status === 404) return false;
      throw error;
    }
  }

  /**
   * Runs `command` in a bash login shell as the PC's user, and answers once it ends. Right after
   * a start the VM agent is not ready for a few seconds, which this waits out.
   */
  async exec(name: string, options: PcplaceExec): Promise<PcplaceExecResult> {
    const timeout = Math.min(PCPLACE_MAX_EXEC_SECONDS, Math.max(1, options.timeoutSeconds));
    return retry(
      async () => {
        const reply = await this.pcCall("POST", name, "/exec", ExecReply, {
          body: {
            command: options.command,
            timeout,
            ...(options.stdin !== undefined && { stdin: options.stdin }),
          },
          signal: options.signal,
          timeoutMs: timeout * 1_000 + EXEC_GRACE_MS,
        });
        if (reply.exit_code !== 0 && AGENT_STARTING.test(reply.stderr))
          throw new AgentStartingError();
        return {
          exitCode: reply.exit_code ?? 124,
          timedOut: reply.timed_out || reply.exit_code === null,
          stdout: reply.stdout,
          stderr: reply.stderr,
        };
      },
      {
        attempts: AGENT_WAIT_ATTEMPTS,
        delayMs: AGENT_WAIT_MS,
        retryable: (error) => error instanceof AgentStartingError,
        signal: options.signal,
      },
    );
  }

  /** Unpacks a tar archive into `directory` as the PC's user. */
  async upload(name: string, directory: string, archive: Uint8Array, signal?: AbortSignal) {
    await this.pcCall(
      "POST",
      name,
      `/files?${new URLSearchParams({ path: directory })}`,
      Accepted,
      {
        body: archive,
        signal,
        timeoutMs: UPLOAD_TIMEOUT_MS,
      },
    );
  }

  private async pcCall<T>(
    method: string,
    name: string,
    action: string,
    schema: z.ZodType<T>,
    options: { body?: unknown; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    try {
      return await this.json(method, `${pcPath(name)}${action}`, schema, options);
    } catch (error) {
      if (error instanceof PcplaceApiError && error.status === 404)
        throw sandboxNotFoundError(`PC Place sandbox ${name} not found`, { cause: error });
      throw error;
    }
  }

  private async json<T>(
    method: string,
    path: string,
    schema: z.ZodType<T>,
    options: { body?: unknown; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    const signal = deadlineSignal(options.timeoutMs ?? REQUEST_TIMEOUT_MS, options.signal);
    const binary = options.body instanceof Uint8Array;
    const response = await this.fetchImpl(`${API_ORIGIN}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/json",
        ...(options.body !== undefined && {
          "content-type": binary ? "application/x-tar" : "application/json",
        }),
      },
      ...(options.body !== undefined && {
        body: binary ? (options.body as Uint8Array<ArrayBuffer>) : JSON.stringify(options.body),
      }),
      redirect: "error",
      signal,
    });
    if (!response.ok) throw await apiError(response, signal);
    const bytes = await readBodyCapped(response, MAX_RESPONSE_BYTES, signal);
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Error("Invalid PC Place API response");
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new Error("Invalid PC Place API response");
    return parsed.data;
  }
}

function pcPath(name: string) {
  return `/v1/pcs/${encodeURIComponent(name)}`;
}

/**
 * 429 is the account's limit on PCs and memory, which frees up as computers are deleted; 401 and
 * 402 (no card on the account) only its operator can fix; 503 means the service has no room now.
 */
async function apiError(response: Response, signal: AbortSignal): Promise<Error> {
  const { status } = response;
  const detail = await bestEffort(
    "read a PC Place error reply",
    readBodyCapped(response, 64 * 1024, deadlineSignal(ERROR_BODY_TIMEOUT_MS, signal)).then(
      (bytes) => ErrorReply.parse(JSON.parse(new TextDecoder().decode(bytes))).error,
    ),
  );
  const error = new PcplaceApiError(status, `PC Place API request failed (${status})`);
  if (status === 401 || status === 402) return new SandboxProviderAccountError({ cause: error });
  if (status === 429) return new SandboxRateLimitError({ cause: error });
  if (status === 503)
    return new SandboxUnresponsiveError("PC Place has no room right now", { cause: error });
  // A PC that is paused or still being made refuses work on it until it runs.
  if (status === 409 && detail && /paused|being made/.test(detail)) {
    const notRunning = new Error(`PC Place computer is not running (${status})`, { cause: error });
    notRunning.name = "SandboxNotRunningError";
    return notRunning;
  }
  return error;
}

/** The API refused the call, so nothing ran: a 4xx, a paused or missing PC, or an account problem. */
export function isPcplaceRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof PcplaceApiError) return error.status < 500;
  if (isSandboxGoneError(error)) return true;
  return error.cause instanceof PcplaceApiError && error.cause.status < 500;
}
