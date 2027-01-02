/**
 * One command over one WebSocket.
 *
 * Client: `{command, stdin, tty}` first, then binary stdin, `{eof: true}`, and `{ack: bytes}` for
 * output it has taken. Closing the socket stops the command.
 * Server: binary output led by a channel byte, `{ack: bytes}` for stdin the command has taken,
 * and last `{exit: code}` or `{error: message}`.
 *
 * Neither end sends more than the window past the last ack: a WebSocket reports no backpressure
 * here, so a workspace archive would otherwise pile up in the object's memory.
 */
const WINDOW_BYTES = 4 * 1024 * 1024;
const FRAME_BYTES = 256 * 1024;
const STDOUT = 1;
const STDERR = 2;
/** `timeout`, which wraps most commands, kills its group this long after SIGTERM, plus a margin. */
const KILL_AFTER_MS = 7_000;
/** How long a finished command's output may stay silent when a child still holds it open. */
const SILENT_MS = 1_000;

type ExecOptions = { stdin?: "pipe"; pty?: boolean };
type StartExec = (command: string[], options: ExecOptions) => Promise<ExecProcess>;
type ClientMessage =
  | { command: string[]; stdin: boolean; tty: boolean }
  | { ack: number }
  | { eof: true };

export function runExec(socket: WebSocket, start: StartExec): void {
  const window = new SendWindow();
  const send = (message: object) => {
    if (!window.closed) socket.send(JSON.stringify(message));
  };
  const fail = (error: unknown) => {
    send({ error: error instanceof Error ? error.message : String(error) });
    window.close();
    socket.close(1000);
  };
  let running: Promise<ExecProcess> | undefined;
  let stdin: Promise<void> = Promise.resolve();
  let exited = false;

  const run = async (process: ExecProcess) => {
    const pump = async (stream: ReadableStream | null | undefined, channel: number) => {
      if (!stream) return;
      for await (const chunk of stream as ReadableStream<Uint8Array>) {
        for (let at = 0; at < chunk.byteLength; at += FRAME_BYTES) {
          const part = chunk.subarray(at, at + FRAME_BYTES);
          if (!(await window.take(part.byteLength))) return;
          const frame = new Uint8Array(part.byteLength + 1);
          frame[0] = channel;
          frame.set(part, 1);
          socket.send(frame);
        }
      }
    };
    const output = Promise.all([pump(process.stdout, STDOUT), pump(process.stderr, STDERR)]);
    output.catch(() => {});
    const code = await process.exitCode;
    exited = true;
    await Promise.race([output, window.silent(SILENT_MS)]);
    send({ exit: code });
    window.close();
    socket.close(1000);
  };

  socket.binaryType = "arraybuffer";
  socket.accept();
  socket.addEventListener("message", ({ data }) => {
    const process = running;
    if (typeof data !== "string") {
      if (!process) return fail(new Error("expected a command first"));
      const bytes = new Uint8Array(data as ArrayBuffer);
      // A command may stop reading early, as `head` does; the rest of its input is dropped.
      stdin = stdin
        .then(async () => writer(await process)?.write(bytes))
        .catch(() => {})
        .then(() => send({ ack: bytes.byteLength }));
      return;
    }
    const message = JSON.parse(data) as ClientMessage;
    if ("ack" in message) return window.give(message.ack);
    if ("eof" in message) {
      stdin = stdin.then(async () => writer(await process)?.close()).catch(() => {});
      return;
    }
    if (process) return fail(new Error("a command is already running"));
    running = (async () =>
      start(message.command, {
        ...(message.stdin ? { stdin: "pipe" as const } : {}),
        ...(message.tty ? { pty: true } : {}),
      }))();
    running.then(run).catch(fail);
  });
  const stop = () => {
    window.close();
    running?.then(
      (process) => {
        if (exited) return;
        process.kill(15);
        setTimeout(() => {
          if (!exited) process.kill(9);
        }, KILL_AFTER_MS);
      },
      () => {},
    );
  };
  socket.addEventListener("close", stop);
  socket.addEventListener("error", stop);

  let stdinWriter: WritableStreamDefaultWriter<Uint8Array> | undefined;
  const writer = (process: ExecProcess | undefined) => {
    stdinWriter ??= (process?.stdin as WritableStream<Uint8Array> | undefined)?.getWriter();
    return stdinWriter;
  };
}

/** Output bytes sent and not yet acknowledged. */
class SendWindow {
  closed = false;
  private inFlight = 0;
  private movedAt = Date.now();
  private waiting: (() => void)[] = [];

  /** Waits for room; false once the socket is gone. */
  async take(bytes: number): Promise<boolean> {
    while (!this.closed && this.inFlight >= WINDOW_BYTES) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.inFlight += bytes;
    this.movedAt = Date.now();
    return !this.closed;
  }

  give(bytes: number): void {
    this.inFlight -= bytes;
    this.movedAt = Date.now();
    this.wake();
  }

  close(): void {
    this.closed = true;
    this.wake();
  }

  /** Resolves once nothing has moved for `ms` while there was room to send. */
  async silent(ms: number): Promise<void> {
    this.movedAt = Date.now();
    while (!this.closed && (this.inFlight >= WINDOW_BYTES || Date.now() - this.movedAt < ms)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private wake(): void {
    for (const resolve of this.waiting.splice(0)) resolve();
  }
}
