import { createInterface } from "node:readline";
import { errorMessage } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { spawnDetachedPiped, stopProcessTree } from "../../cli-models/cli-process.js";
import { sanitizeSensitiveText } from "../pi/pi-runtime-errors.js";

/** A JSON-RPC error the agent answered a request with. */
export class AcpRequestError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpRequestError";
  }
}

type Message = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: unknown };
};

export interface AcpConnection {
  request<T = Record<string, unknown>>(method: string, params: unknown): Promise<T>;
  notify(method: string, params: unknown): void;
  /** Every line the agent sends, answered or not, resets this clock. */
  lastHeardAt(): number;
  /** Settles when the agent exits or stops answering; the reason says why. */
  readonly exited: Promise<Error>;
  stderrTail(): string;
  stop(): void;
}

/** Dispatch synchronously under the owner's lock, then wait outside the transaction.
 * Observe even an immediate CLI failure while the transaction is still committing. */
export async function dispatchAcpRequest<T>(
  owner: { start: <R>(write: () => R) => Promise<R> } | undefined,
  write: () => Promise<T>,
): Promise<T> {
  if (!owner) return write();
  const { pending } = await owner.start(() => ({ pending: Promise.allSettled([write()]) }));
  const [result] = await pending;
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

export interface AcpHandlers {
  /** A notification from the agent, such as `session/update`. */
  onNotification(method: string, params: Record<string, unknown>): void;
  /** A request from the agent; its result is the answer, a throw answers with an error. */
  onRequest(method: string, params: Record<string, unknown>): Promise<unknown>;
}

const STDERR_TAIL_CHARS = 2_000;
const METHOD_NOT_FOUND = -32601;
/** The Agent Client Protocol's error code for a request that needs the agent signed in. */
export const ACP_AUTH_REQUIRED = -32000;
/** The ACP protocol version this client speaks. */
const ACP_PROTOCOL_VERSION = 1;

interface AcpInitialization {
  capabilities: Record<string, unknown>;
  sessionCapabilities: Record<string, unknown>;
  endSession?: "session/delete" | "session/close";
}

/** Performs the ACP `initialize` handshake and extracts the agent's session capabilities. */
export async function initializeAcpConnection(
  agent: AcpConnection,
  label: string,
  step: <T>(work: Promise<T>) => Promise<T>,
): Promise<AcpInitialization> {
  const init = await step(
    agent.request<Record<string, unknown>>("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    }),
  );
  if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
    throw new Error(
      `${label} speaks Agent Client Protocol version ${String(init.protocolVersion)}, not ${ACP_PROTOCOL_VERSION}.`,
    );
  }
  const capabilities = record(init.agentCapabilities);
  const sessionCapabilities = record(capabilities.sessionCapabilities);
  const endSession = sessionCapabilities.delete
    ? "session/delete"
    : sessionCapabilities.close
      ? "session/close"
      : undefined;
  return { capabilities, sessionCapabilities, endSession };
}

/**
 * Starts an agent that speaks the Agent Client Protocol over stdio: newline-delimited JSON-RPC
 * 2.0, the client on our side. The agent leads its own process group, so stopping it also stops
 * whatever it started.
 */
export function startAcpAgent(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string> },
  handlers: AcpHandlers,
): AcpConnection {
  const { child, stderrTail } = spawnDetachedPiped(command, args, options, STDERR_TAIL_CHARS);
  let heardAt = Date.now();
  let nextId = 1;
  const pending = new Map<
    number,
    { method: string; resolve(value: unknown): void; reject(error: Error): void }
  >();
  let ended: Error | undefined;
  let endConnection: (error: Error) => void = () => {};
  const exited = new Promise<Error>((resolve) => {
    endConnection = (error) => {
      if (ended) return;
      ended = error;
      for (const call of pending.values()) call.reject(error);
      pending.clear();
      resolve(error);
    };
  });
  // An agent that stops reading can answer nothing more, even while it keeps running.
  // An exit or a failed start says more, so it goes first when both happen.
  const inputClosed = (error?: Error) =>
    setImmediate(() =>
      endConnection(
        new Error(`stopped reading its input${error?.message ? ` (${error.message})` : ""}`),
      ),
    );
  child.stdin.on("error", inputClosed);
  child.stdin.once("close", inputClosed);
  child.once("error", (error) => endConnection(error));
  // `exit` comes as soon as the process ends, before its pipes close, so its code is what's reported.
  child.once("exit", (code, signal) =>
    endConnection(new Error(`exited (${signal ?? `exit code ${code ?? "unknown"}`})`)),
  );

  const write = (message: Message) => {
    if (ended || child.stdin.destroyed || !child.stdin.writable) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };

  const answer = async (message: Message & { method: string }) => {
    const params = record(message.params);
    try {
      const result = await handlers.onRequest(message.method, params);
      write({ id: message.id, result: result ?? null });
    } catch (error) {
      const code = error instanceof AcpRequestError ? error.code : METHOD_NOT_FOUND;
      write({
        id: message.id,
        error: { code, message: errorMessage(error) },
      });
    }
  };

  void (async () => {
    for await (const line of createInterface({
      input: child.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    })) {
      if (!line.trim()) continue;
      let message: Message;
      try {
        message = JSON.parse(line) as Message;
      } catch (error) {
        // Agents log to stdout by mistake now and then; a stray line is not a message.
        getLogger().warn("The agent CLI printed a line that is not a protocol message", {
          line: sanitizeSensitiveText(line.slice(0, 200)),
          error,
        });
        continue;
      }
      if (!message || typeof message !== "object") continue;
      // Only protocol messages count as the agent being alive; stray output does not.
      heardAt = Date.now();
      if (typeof message.method === "string") {
        if (message.id === undefined || message.id === null) {
          try {
            handlers.onNotification(message.method, record(message.params));
          } catch (error) {
            // One malformed update must not end the turn's reading.
            getLogger().warn("The agent CLI sent a notification that could not be read", {
              method: message.method,
              error,
            });
          }
        } else {
          void answer(message as Message & { method: string });
        }
        continue;
      }
      const call = typeof message.id === "number" ? pending.get(message.id) : undefined;
      if (!call) continue;
      pending.delete(message.id as number);
      if (message.error) {
        call.reject(
          new AcpRequestError(
            call.method,
            typeof message.error.code === "number" ? message.error.code : 0,
            typeof message.error.message === "string" ? message.error.message : "unknown error",
            message.error.data,
          ),
        );
      } else {
        call.resolve(message.result);
      }
    }
    // An agent that closed its output can answer nothing more; an exit, if one follows, says more.
    setImmediate(() => endConnection(new Error("closed its output")));
  })().catch((error: unknown) =>
    endConnection(error instanceof Error ? error : new Error(String(error))),
  );

  return {
    request<T>(method: string, params: unknown) {
      if (ended) return Promise.reject(ended);
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject });
        write({ id, method, params });
      });
    },
    notify(method, params) {
      write({ method, params });
    },
    lastHeardAt: () => heardAt,
    exited,
    stderrTail,
    stop() {
      stopProcessTree(child);
      endConnection(new Error("stopped"));
    },
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
