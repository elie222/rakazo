import type { Readable } from "node:stream";
import WebSocket from "ws";

/** Input sent past the last byte the command took. The Worker holds output to the same window. */
const WINDOW_BYTES = 4 * 1024 * 1024;
const FRAME_BYTES = 256 * 1024;
const STDOUT = 1;
const HANDSHAKE_TIMEOUT_MS = 30_000;
/** Cloudflare drops a silent connection after about 100 seconds. */
const PING_MS = 30_000;

export interface CloudflareMachine {
  botId: string;
  running: boolean;
  /** Why the container is not running, when Cloudflare said. */
  failure?: string;
}

export interface CloudflareCreateOptions {
  botId: string;
  /** A Cloudflare instance type, such as `standard-2`. */
  instance: string;
  env: Record<string, string>;
}

export interface CloudflareExecOptions {
  stdin?: Readable;
  tty?: boolean;
  /** Stops the command. */
  signal: AbortSignal;
  /** The Worker sends more only once a returned promise settles. */
  stdout(data: Buffer): void | Promise<void> | undefined;
  stderr(data: Buffer): void;
}

/** What the provider needs from the Worker in `infra/sandboxes/cloudflare`. */
export interface CloudflareClient {
  /** The origin of the Worker, which also serves the screens. */
  readonly origin: string;
  /** Headers that authenticate a request about one computer. */
  headers(name: string): Record<string, string>;
  create(name: string, options: CloudflareCreateOptions, signal: AbortSignal): Promise<void>;
  get(name: string, signal: AbortSignal): Promise<CloudflareMachine | undefined>;
  /** Deletes the computer; one that does not exist counts as deleted. */
  remove(name: string, signal: AbortSignal): Promise<void>;
  /** Runs an argv as the image user and resolves to its exit status. */
  exec(name: string, command: string[], options: CloudflareExecOptions): Promise<number>;
}

type ServerMessage = { ack: number } | { exit: number } | { error: string };

export class CloudflareWorkerClient implements CloudflareClient {
  readonly origin: string;

  constructor(
    url: string,
    private readonly token: string,
  ) {
    const { protocol, origin } = new URL(url);
    if (protocol !== "https:") throw new Error("CLOUDFLARE_SANDBOX_URL must use https");
    this.origin = origin;
  }

  headers(name: string): Record<string, string> {
    return { Authorization: `Bearer ${this.token}`, "X-Rakazo-Computer": name };
  }

  async create(name: string, options: CloudflareCreateOptions, signal: AbortSignal) {
    await this.request("PUT", name, signal, options);
  }

  async get(name: string, signal: AbortSignal): Promise<CloudflareMachine | undefined> {
    const response = await this.request("GET", name, signal);
    return response && ((await response.json()) as CloudflareMachine);
  }

  async remove(name: string, signal: AbortSignal): Promise<void> {
    await this.request("DELETE", name, signal);
  }

  exec(name: string, command: string[], options: CloudflareExecOptions): Promise<number> {
    const { stdin, signal } = options;
    return new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`${this.origin.replace(/^http/, "ws")}/exec`, {
        headers: this.headers(name),
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        followRedirects: false,
        perMessageDeflate: false,
      });
      const input = new InputWindow();
      let answered = true;
      const ping = setInterval(() => {
        if (!answered) return settle(() => reject(new Error("Cloudflare stopped answering")));
        answered = false;
        if (socket.readyState === WebSocket.OPEN) socket.ping();
      }, PING_MS);
      const abort = () => settle(() => reject(signal.reason));
      let settled = false;
      const settle = (finish: () => void) => {
        if (settled) return;
        settled = true;
        clearInterval(ping);
        signal.removeEventListener("abort", abort);
        input.close();
        // Closing the socket is what stops the command.
        if (socket.readyState === WebSocket.OPEN) socket.close(1000);
        else socket.terminate();
        finish();
      };
      const send = (message: object) => {
        if (!settled) socket.send(JSON.stringify(message));
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) return abort();

      socket.on("open", () => {
        send({ command, stdin: stdin !== undefined, tty: options.tty === true });
        if (!stdin) return;
        void (async () => {
          for await (const chunk of stdin) {
            const bytes = Buffer.from(chunk as Uint8Array);
            for (let at = 0; at < bytes.byteLength; at += FRAME_BYTES) {
              const part = bytes.subarray(at, at + FRAME_BYTES);
              if (!(await input.take(part.byteLength))) return;
              socket.send(part);
            }
          }
          send({ eof: true });
        })().catch((error: unknown) => settle(() => reject(error)));
      });
      socket.on("message", (data: Buffer, binary: boolean) => {
        answered = true;
        if (settled) return;
        if (!binary) {
          const message = JSON.parse(data.toString("utf8")) as ServerMessage;
          if ("ack" in message) input.give(message.ack);
          else if ("exit" in message) settle(() => resolve(message.exit));
          else settle(() => reject(new Error(`Cloudflare exec failed: ${message.error}`)));
          return;
        }
        const output = data.subarray(1);
        if (data[0] !== STDOUT) {
          options.stderr(output);
          send({ ack: output.byteLength });
          return;
        }
        void Promise.resolve(options.stdout(output)).then(() => send({ ack: output.byteLength }));
      });
      socket.on("pong", () => {
        answered = true;
      });
      socket.on("error", (error) => settle(() => reject(error)));
      socket.on("close", (code) =>
        settle(() => reject(new Error(`Cloudflare closed the command's connection (${code})`))),
      );
    });
  }

  /** Resolves to undefined when the Worker has no such computer. */
  private async request(
    method: "GET" | "PUT" | "DELETE",
    name: string,
    signal: AbortSignal,
    body?: object,
  ): Promise<Response | undefined> {
    const response = await fetch(`${this.origin}/computer`, {
      method,
      headers: this.headers(name),
      redirect: "error",
      signal,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.ok) return response;
    const detail = (await response.text()).slice(0, 500);
    if (response.status === 404 && detail === "No such computer") return undefined;
    throw new Error(`Cloudflare computers Worker error (${response.status}): ${detail}`);
  }
}

/** Input bytes sent and not yet taken by the command. */
class InputWindow {
  private inFlight = 0;
  private closed = false;
  private wake: (() => void) | undefined;

  /** Waits for room; false once the command is over. */
  async take(bytes: number): Promise<boolean> {
    while (!this.closed && this.inFlight >= WINDOW_BYTES) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    this.inFlight += bytes;
    return !this.closed;
  }

  give(bytes: number): void {
    this.inFlight -= bytes;
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }
}
