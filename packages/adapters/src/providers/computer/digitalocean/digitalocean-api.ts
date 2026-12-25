import { SandboxRateLimitError } from "@rakazo/adapter-kit";
import { cancelResponseBody, deadlineSignal, parseRetryAfter } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import { sandboxNotFoundError } from "../../../computers/sandbox/sandbox-errors.js";
import { readBodyCapped } from "../../../web/web-ssrf.js";

const API_ORIGIN = "https://api.digitalocean.com";
const API_PATH = "/v2/harness-runtime";
const REQUEST_TIMEOUT_MS = 30_000;
/** A refusal's body only names it; a stream's long deadline must not hold the caller for it. */
const ERROR_BODY_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** DigitalOcean ends a streamed command after 15 minutes whatever it is asked for. */
export const DIGITALOCEAN_MAX_EXEC_SECONDS = 900;
/** How long past the command's own timeout the stream may stay open before the adapter ends it. */
const EXEC_GRACE_MS = 15_000;

export type DigitalOceanFetch = (input: string, init: RequestInit) => Promise<Response>;

/** The session states the adapter acts on; any other is starting, updating or failing. */
export const SESSION_READY = "SESSION_STATUS_READY";
export const SESSION_PAUSED = "SESSION_STATUS_PAUSED";
const ENDED = new Set(["SESSION_STATUS_DESTROYED", "SESSION_STATUS_FAILED"]);

const Session = z.object({
  session_id: z.string().min(1),
  status: z.string().catch("SESSION_STATUS_UNSPECIFIED"),
});
export type DigitalOceanSession = z.infer<typeof Session>;
const SessionReply = z.object({ session: Session });
const ConfigReply = z.object({ config: z.object({ id: z.string().min(1) }) });
const ConfigList = z.object({
  configs: z.array(z.object({ id: z.string().min(1), name: z.string() })).catch([]),
});
const ErrorReply = z.object({ id: z.string().optional(), message: z.string().optional() });
const StreamOutput = z.object({ data: z.string() });
const StreamExit = z.object({ exit_code: z.number().int() });

/** A refusal from the DigitalOcean API: its status and its short error id, never its body. */
export class DigitalOceanApiError extends Error {
  constructor(
    readonly status: number,
    readonly id: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "DigitalOceanApiError";
  }
}

export interface ExecOptions {
  argv: string[];
  stdin?: Uint8Array;
  workdir?: string;
  timeoutMs: number;
  /** Output kept in memory past this fails the command. */
  maxOutputBytes: number;
  signal?: AbortSignal;
  onOutput(stream: "stdout" | "stderr", data: Buffer): void;
}

/** How a command ended: its exit code, or that its deadline or the caller's signal stopped it. */
export type ExecOutcome = { exitCode: number } | { timedOut: true } | { aborted: true };

/** The Harness Runtime calls a computer makes, over the REST API with the account's token. */
export class DigitalOceanApi {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: DigitalOceanFetch = (input, init) => fetch(input, init),
  ) {}

  /** The authenticated tunnels the screen proxy opens to ports inside the session's sandbox. */
  tunnel(sessionId: string) {
    return {
      url: (port: number) =>
        `wss://api.digitalocean.com${API_PATH}${sessionPath(sessionId)}/port-forward/${port}`,
      headers: { authorization: `Bearer ${this.token}` },
    };
  }

  /** The id of the active config named `name`, creating it from `manifest` the first time. */
  async ensureConfig(name: string, manifest: string, signal?: AbortSignal): Promise<string> {
    const existing = await this.findConfig(name, signal);
    if (existing) return existing;
    try {
      const reply = await this.json("POST", "/configs", ConfigReply, {
        body: { name, manifest_yaml: manifest },
        signal,
      });
      return reply.config.id;
    } catch (error) {
      // Another server created it first; configs are immutable, so its content is the same.
      if (!(error instanceof DigitalOceanApiError) || error.status !== 409) throw error;
      const created = await this.findConfig(name, signal);
      if (!created) throw error;
      return created;
    }
  }

  async createSession(name: string, configId: string, signal?: AbortSignal) {
    const reply = await this.json("POST", "/sessions", SessionReply, {
      body: { name, config_id: configId },
      signal,
    });
    return reply.session;
  }

  /** The session, or a `SandboxNotFoundError` once DigitalOcean no longer has it running or paused. */
  async session(sessionId: string, signal?: AbortSignal): Promise<DigitalOceanSession> {
    const reply = await this.sessionCall(sessionId, signal);
    if (ENDED.has(reply.session.status))
      throw sandboxNotFoundError(`DigitalOcean sandbox ${sessionId} not found`);
    return reply.session;
  }

  async pause(sessionId: string, signal?: AbortSignal): Promise<void> {
    await this.sessionAction(sessionId, "/pause", signal);
  }

  async resume(sessionId: string, signal?: AbortSignal): Promise<void> {
    await this.sessionAction(sessionId, "/resume", signal);
  }

  /** DigitalOcean answers a session action with an empty 204. */
  private async sessionAction(sessionId: string, action: string, signal?: AbortSignal) {
    try {
      const response = await this.send("POST", `${sessionPath(sessionId)}${action}`, {
        signal: deadlineSignal(REQUEST_TIMEOUT_MS, signal),
      });
      cancelResponseBody(response);
    } catch (error) {
      throw sessionGone(error, sessionId);
    }
  }

  /** False when the session was already gone. */
  async destroy(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const response = await this.send("DELETE", sessionPath(sessionId), { signal });
      cancelResponseBody(response);
      return true;
    } catch (error) {
      if (error instanceof DigitalOceanApiError && error.status === 404) return false;
      throw error;
    }
  }

  /**
   * Runs `argv` in the sandbox over the event stream, which carries output as it is written and
   * has DigitalOcean's longest command budget. Closing the stream ends the command.
   */
  async exec(sessionId: string, options: ExecOptions): Promise<ExecOutcome> {
    const timeoutSeconds = Math.min(
      DIGITALOCEAN_MAX_EXEC_SECONDS,
      Math.max(1, Math.ceil(options.timeoutMs / 1_000)),
    );
    const signal = deadlineSignal(timeoutSeconds * 1_000 + EXEC_GRACE_MS, options.signal);
    let outputBytes = 0;
    const onOutput: ExecOptions["onOutput"] = (stream, data) => {
      outputBytes += data.byteLength;
      if (outputBytes > options.maxOutputBytes)
        throw new Error(`DigitalOcean command output exceeds ${options.maxOutputBytes} bytes`);
      options.onOutput(stream, data);
    };
    try {
      let response: Response;
      try {
        response = await this.send("POST", `${sessionPath(sessionId)}/sandbox/exec`, {
          body: {
            argv: options.argv,
            timeout_seconds: timeoutSeconds,
            ...(options.workdir && { workdir: options.workdir }),
            ...(options.stdin?.byteLength && {
              stdin: Buffer.from(options.stdin).toString("base64"),
            }),
          },
          accept: "text/event-stream",
          signal,
          streaming: true,
        });
      } catch (error) {
        if (error instanceof DigitalOceanApiError && error.status === 504)
          return { timedOut: true };
        throw error;
      }
      const exitCode = await readExecStream(response, onOutput);
      if (exitCode === undefined) throw new Error("DigitalOcean command stream ended early");
      return { exitCode };
    } catch (error) {
      if (options.signal?.aborted) return { aborted: true };
      if (signal.aborted) return { timedOut: true };
      throw sessionGone(error, sessionId);
    }
  }

  private async findConfig(name: string, signal?: AbortSignal) {
    const reply = await this.json(
      "GET",
      `/configs?${new URLSearchParams({ search: name, page_size: "200" })}`,
      ConfigList,
      { signal },
    );
    return reply.configs.find((config) => config.name.toLowerCase() === name.toLowerCase())?.id;
  }

  private async sessionCall(sessionId: string, signal?: AbortSignal) {
    try {
      return await this.json("GET", sessionPath(sessionId), SessionReply, { signal });
    } catch (error) {
      throw sessionGone(error, sessionId);
    }
  }

  private async json<T>(
    method: string,
    path: string,
    schema: z.ZodType<T>,
    options: { body?: unknown; signal?: AbortSignal },
  ): Promise<T> {
    const signal = deadlineSignal(REQUEST_TIMEOUT_MS, options.signal);
    const response = await this.send(method, path, { ...options, signal });
    const bytes = await readBodyCapped(response, MAX_RESPONSE_BYTES, signal);
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Error("Invalid DigitalOcean API response");
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new Error("Invalid DigitalOcean API response");
    return parsed.data;
  }

  private async send(
    method: string,
    path: string,
    options: { body?: unknown; signal?: AbortSignal; accept?: string; streaming?: boolean },
  ): Promise<Response> {
    const signal = options.streaming
      ? options.signal
      : deadlineSignal(REQUEST_TIMEOUT_MS, options.signal);
    const response = await this.fetchImpl(`${API_ORIGIN}${API_PATH}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: options.accept ?? "application/json",
        ...(options.body !== undefined && { "content-type": "application/json" }),
      },
      ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
      redirect: "error",
      signal,
    });
    if (response.ok) return response;
    if (response.status === 429) {
      cancelResponseBody(response);
      throw new SandboxRateLimitError({
        retryAfterMs: parseRetryAfter(
          response.headers.get("retry-after") ?? resetAfter(response.headers),
        ),
      });
    }
    throw await apiError(response, signal);
  }
}

function sessionPath(sessionId: string) {
  return `/sessions/${encodeURIComponent(sessionId)}`;
}

/** Seconds until `ratelimit-reset`, the epoch second DigitalOcean's oldest counted request expires. */
function resetAfter(headers: Headers): string | null {
  const reset = Number(headers.get("ratelimit-reset"));
  if (!Number.isFinite(reset) || reset <= 0) return null;
  return String(Math.max(0, Math.ceil(reset - Date.now() / 1_000)));
}

/** Keeps the status and DigitalOcean's short error id; its message can echo request details. */
async function apiError(response: Response, signal?: AbortSignal): Promise<DigitalOceanApiError> {
  // The status alone still says what failed.
  const id = await bestEffort(
    "read a DigitalOcean error reply",
    readBodyCapped(response, 64 * 1024, deadlineSignal(ERROR_BODY_TIMEOUT_MS, signal)).then(
      (bytes) => ErrorReply.parse(JSON.parse(new TextDecoder().decode(bytes))).id,
    ),
  );
  const safeId = id && /^[a-z_]{1,64}$/.test(id) ? id : undefined;
  return new DigitalOceanApiError(
    response.status,
    safeId,
    `DigitalOcean API request failed (${response.status}${safeId ? ` ${safeId}` : ""})`,
  );
}

/** A 404 on a call about the session itself means DigitalOcean no longer has it. */
function sessionGone(error: unknown, sessionId: string) {
  return error instanceof DigitalOceanApiError && error.status === 404
    ? sandboxNotFoundError(`DigitalOcean sandbox ${sessionId} not found`, { cause: error })
    : error;
}

/** Hands each output chunk on as it arrives; the exit code, or undefined for a stream cut short. */
async function readExecStream(
  response: Response,
  onOutput: ExecOptions["onOutput"],
): Promise<number | undefined> {
  if (!response.body) throw new Error("DigitalOcean returned no command output");
  const decoder = new TextDecoder();
  let buffered = "";
  const reader = response.body.getReader();
  let finished = false;
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) {
        buffered += decoder.decode();
        finished = true;
        break;
      }
      buffered += decoder.decode(chunk, { stream: true });
      let boundary = buffered.search(/\r?\n\r?\n/);
      while (boundary >= 0) {
        const block = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary).replace(/^\r?\n\r?\n/, "");
        const exitCode = handleEvent(block, onOutput);
        if (exitCode !== undefined) {
          return exitCode;
        }
        boundary = buffered.search(/\r?\n\r?\n/);
      }
    }
  } finally {
    if (!finished) {
      await bestEffort("cancel DigitalOcean exec stream", reader.cancel());
    }
    reader.releaseLock();
  }
  return handleEvent(buffered, onOutput);
}

function handleEvent(block: string, onOutput: ExecOptions["onOutput"]): number | undefined {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return undefined;
  if (event === "stdout" || event === "stderr") {
    onOutput(event, Buffer.from(StreamOutput.parse(JSON.parse(data.join("\n"))).data, "base64"));
    return undefined;
  }
  if (event === "exit") return StreamExit.parse(JSON.parse(data.join("\n"))).exit_code;
  if (event === "error") throw new Error("DigitalOcean command stream failed");
  return undefined;
}
