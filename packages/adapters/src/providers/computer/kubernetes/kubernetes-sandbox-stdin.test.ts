import { once } from "node:events";
import type { Readable } from "node:stream";
import { PassThrough } from "node:stream";
import type { Exec } from "@kubernetes/client-node";
import { WebSocketHandler } from "@kubernetes/client-node/dist/web-socket-handler.js";
import type { AdapterContext, ComputerRef, PortableFile } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { KubernetesSandboxSdk } from "./kubernetes-sandbox.js";
import { KubernetesSandboxProvider } from "./kubernetes-sandbox.js";
import { providerFor } from "./kubernetes-sandbox.test-support.js";

const FILE_BYTES = 1024 * 1024;
const FILE_COUNT = 64;
const SAFETY_CAP_BYTES = 160 * 1024 * 1024;
/** Requirement: a stuck exec socket holds at most 4 MiB plus one tar body chunk. */
const STDIN_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const STDIN_LOW_WATER_BYTES = STDIN_HIGH_WATER_BYTES / 2;
const TAR_CHUNK_BYTES = 256 * 1024;
const STDIN_WINDOW_BYTES = STDIN_HIGH_WATER_BYTES + TAR_CHUNK_BYTES + 64;
/** `importWorkspace` uses the bulk-transfer deadline; the transport adds this grace before exit 124. */
const BULK_TRANSFER_TIMEOUT_MS = 30 * 60_000;
const RAW_EXEC_TIMEOUT_GRACE_MS = 10_000;

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

const computer: ComputerRef = {
  id: "pod",
  botId: "bot-a",
  kind: "kubernetes",
  providerRef: "pod",
};

interface StdinPressure {
  buffered: number;
  max: number;
  sent: number;
  closeFrames: number;
  frames: Buffer[];
}

function byteLength(data: unknown): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (data instanceof Uint8Array) return data.byteLength;
  return 0;
}

function isCloseFrame(data: unknown): boolean {
  return data instanceof Uint8Array && data.byteLength === 2 && data[0] === 255 && data[1] === 0;
}

/**
 * One exec's far end. `send` grows `bufferedAmount` and, when `drain` is set, drops it before
 * returning. `close` does not emit `onclose`: a real socket's close handshake from an earlier
 * exec (browser shutdown) would otherwise land on the import. client-node's stdin handler is
 * the only writer.
 */
function execSocket(transport: WebSocket, options: { drain: boolean; keepFrames?: boolean }) {
  const pressure: StdinPressure = { buffered: 0, max: 0, sent: 0, closeFrames: 0, frames: [] };
  const handlers: {
    onclose: ((event?: { code?: number; reason?: string }) => void) | null;
    onerror: ((event?: unknown) => void) | null;
  } = { onclose: null, onerror: null };
  const socket = new Proxy(transport, {
    get(target, prop, receiver) {
      if (prop === "bufferedAmount") return pressure.buffered;
      if (prop === "protocol") return "v5.channel.k8s.io";
      if (prop === "onclose") return handlers.onclose;
      if (prop === "onerror") return handlers.onerror;
      if (prop === "close" || prop === "pause" || prop === "resume" || prop === "terminate") {
        return () => undefined;
      }
      if (prop === "send") {
        return (data: unknown) => {
          const size = byteLength(data);
          pressure.buffered += size;
          pressure.sent += size;
          if (pressure.buffered > pressure.max) pressure.max = pressure.buffered;
          if (isCloseFrame(data)) pressure.closeFrames += 1;
          if (options.keepFrames && data instanceof Uint8Array)
            pressure.frames.push(Buffer.from(data));
          if (options.drain) pressure.buffered = 0;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(_target, prop, value) {
      if (prop === "onclose") {
        handlers.onclose = typeof value === "function" ? value : null;
        return true;
      }
      if (prop === "onerror") {
        handlers.onerror = typeof value === "function" ? value : null;
        return true;
      }
      return false;
    },
  });
  return { socket, pressure };
}

/** A live v5 socket, only so each exec proxy has a WebSocket target. Stdin is not written to it. */
async function openStdinSocket(options: {
  drain: boolean;
  keepFrames?: boolean;
  statusOnBytes?: number;
}) {
  const server = new WebSocketServer({
    port: 0,
    handleProtocols: (protocols) =>
      protocols.has("v5.channel.k8s.io") ? "v5.channel.k8s.io" : false,
  });
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("missing port");
  server.on("connection", (remote) => {
    remote.on("error", () => undefined);
  });
  const raw = new WebSocket(`ws://127.0.0.1:${address.port}/`, ["v5.channel.k8s.io"]);
  raw.on("error", () => undefined);
  await once(raw, "open");
  if (raw.protocol !== "v5.channel.k8s.io") throw new Error("exec socket did not negotiate v5");
  const box: { pressure?: StdinPressure } = {};
  const exec = vi.fn(async (...args: Parameters<Exec["exec"]>) => {
    const stdin = args[6];
    const status = args[8];
    const { socket, pressure } = execSocket(raw, options);
    if (stdin) {
      box.pressure = pressure;
      WebSocketHandler.handleStandardInput(socket, stdin);
      // Held-open stdin (RawExec.holdStdinOpen) never signals end-of-stream: like the real
      // `tar -x` / `head -c N`, this fake reports status once it has consumed the promised
      // bytes, which is how the command terminates on a v4-only exec proxy.
      const seen: { total: number } = { total: 0 };
      stdin.on("data", (chunk) => {
        seen.total += byteLength(chunk);
        if (options.statusOnBytes !== undefined && seen.total >= options.statusOnBytes) {
          status?.({ status: "Success" });
        }
      });
      stdin.on("end", () => status?.({ status: "Success" }));
    } else queueMicrotask(() => status?.({ status: "Success" }));
    return socket;
  });
  let closed = false;
  return {
    exec,
    box,
    close: async () => {
      if (closed) return;
      closed = true;
      raw.terminate();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function stdinPressure(far: { box: { pressure?: StdinPressure } }): StdinPressure {
  const pressure = far.box.pressure;
  if (!pressure) throw new Error("import exec has not attached stdin");
  return pressure;
}

interface FilePulls {
  pulls: number;
  bytes: number;
  returned: boolean;
}

function workspaceFiles(pulls: FilePulls): AsyncIterable<PortableFile> {
  return (async function* files() {
    try {
      for (let index = 0; index < FILE_COUNT; index += 1) {
        if (pulls.bytes + FILE_BYTES > SAFETY_CAP_BYTES) {
          throw new Error("stdin test exceeded the safety cap");
        }
        pulls.pulls += 1;
        pulls.bytes += FILE_BYTES;
        yield { path: `file-${index}.bin`, content: Buffer.alloc(FILE_BYTES, index & 0xff) };
      }
    } finally {
      pulls.returned = true;
    }
  })();
}

function freshPulls(): FilePulls {
  return { pulls: 0, bytes: 0, returned: false };
}

/** Waits until a stuck socket has held the producer at the stdin window. */
async function whenStdinIsHeld(
  far: { box: { pressure?: StdinPressure } },
  pulls: FilePulls,
): Promise<StdinPressure> {
  await vi.waitFor(() =>
    expect(far.box.pressure?.max ?? 0).toBeGreaterThanOrEqual(STDIN_HIGH_WATER_BYTES),
  );
  const pressure = stdinPressure(far);
  const seen = pulls.pulls;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(pulls.pulls).toBe(seen);
  expect(seen).toBeGreaterThan(0);
  expect(pressure.max).toBeLessThanOrEqual(STDIN_WINDOW_BYTES);
  expect(pressure.buffered).toBe(pressure.sent);
  expect(seen).toBeLessThan(FILE_COUNT);
  expect(pressure.closeFrames).toBe(0);
  return pressure;
}

class OpenExec extends KubernetesSandboxProvider {
  run(
    target: ComputerRef,
    command: string[],
    signal: AbortSignal,
    timeoutMs: number,
    stdin?: Readable,
  ) {
    return this.execRaw(target, command, signal, timeoutMs, stdin);
  }
}

function openProvider(exec: KubernetesSandboxSdk["exec"]["exec"]) {
  return new OpenExec(
    {},
    {
      core: {
        readNamespacedPod: vi.fn<KubernetesSandboxSdk["core"]["readNamespacedPod"]>(),
        createNamespacedPod: vi.fn<KubernetesSandboxSdk["core"]["createNamespacedPod"]>(),
        deleteNamespacedPod: vi.fn<KubernetesSandboxSdk["core"]["deleteNamespacedPod"]>(),
      },
      exec: { exec },
    },
  );
}

describe("kubernetes exec stdin backpressure", () => {
  it("kubernetes-import-stdin-backpressure", async () => {
    const far = await openStdinSocket({ drain: false });
    const controller = new AbortController();
    const pulls = freshPulls();
    const pending = providerFor({}, far.exec).importWorkspace(computer, workspaceFiles(pulls), {
      ...context,
      signal: controller.signal,
    });
    const settled = pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      const pressure = await whenStdinIsHeld(far, pulls);
      expect(pressure.sent).toBeLessThan(8 * 1024 * 1024);
    } finally {
      controller.abort();
      await settled;
      await far.close();
    }
  });

  it("keeps a draining exec socket to about one tar chunk", async () => {
    const far = await openStdinSocket({ drain: true, statusOnBytes: true });
    const pulls = freshPulls();
    try {
      await providerFor({}, far.exec).importWorkspace(computer, workspaceFiles(pulls), context);
      const pressure = stdinPressure(far);
      expect(pulls.pulls).toBe(FILE_COUNT);
      expect(pressure.max).toBeGreaterThan(0);
      expect(pressure.max).toBeLessThanOrEqual(TAR_CHUNK_BYTES + 64);
      // Held-open stdin sends no v5 CloseStream frame; the archive's end-of-archive
      // marker terminates the command and the status arrives on the normal channel.
      expect(pressure.closeFrames).toBe(0);
    } finally {
      await far.close();
    }
  });

  it("completes an import whose stdin stream is never ended (v4 proxy shape)", async () => {
    const far = await openStdinSocket({ drain: true, keepFrames: true, statusOnBytes: true });
    async function* files() {
      yield { path: "a.txt", content: Buffer.from("hi") };
    }
    try {
      const pending = providerFor({}, far.exec).importWorkspace(computer, files(), context);
      await expect(pending).resolves.toBeUndefined();
      const pressure = stdinPressure(far);
      const frames = pressure.frames;
      expect(frames.length).toBeGreaterThan(0);
      expect(frames[0]?.[0]).toBe(0);
      // No v5 CloseStream frame: the connection outlives the stream, and the fake command
      // reports its status once it has consumed the archive bytes.
      expect(pressure.closeFrames).toBe(0);
    } finally {
      await far.close();
    }
  });

  it("resumes stdin after the socket drains below the low-water mark", async () => {
    const far = await openStdinSocket({ drain: false });
    const controller = new AbortController();
    const pulls = freshPulls();
    const pending = providerFor({}, far.exec).importWorkspace(computer, workspaceFiles(pulls), {
      ...context,
      signal: controller.signal,
    });
    const settled = pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      const pressure = await whenStdinIsHeld(far, pulls);
      const pausedPulls = pulls.pulls;
      expect(pressure.buffered).toBeGreaterThan(STDIN_LOW_WATER_BYTES);
      pressure.buffered = 0;
      await vi.waitFor(() => expect(pulls.pulls).toBeGreaterThan(pausedPulls));
      expect(pressure.max).toBeLessThanOrEqual(STDIN_WINDOW_BYTES);
      expect(pulls.pulls).toBeLessThan(FILE_COUNT);
    } finally {
      controller.abort();
      await settled;
      await far.close();
    }
  });

  it("aborts a paused import without waiting for the bulk timeout", async () => {
    const far = await openStdinSocket({ drain: false });
    const controller = new AbortController();
    const pulls = freshPulls();
    const pending = providerFor({}, far.exec).importWorkspace(computer, workspaceFiles(pulls), {
      ...context,
      signal: controller.signal,
    });
    try {
      const pressure = await whenStdinIsHeld(far, pulls);
      const queued = pressure.sent;
      controller.abort();
      const error = await pending.then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error instanceof Error ? error.message : "").toContain("command aborted");
      expect(pulls.returned).toBe(true);
      expect(pressure.sent).toBeLessThan(queued + TAR_CHUNK_BYTES);
    } finally {
      controller.abort();
      await far.close();
    }
  });

  it("times out a paused import at the command deadline", async () => {
    const far = await openStdinSocket({ drain: false });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pulls = freshPulls();
    try {
      let settled = false;
      const outcome = providerFor({}, far.exec)
        .importWorkspace(computer, workspaceFiles(pulls), context)
        .then(
          () => undefined,
          (error: unknown) => error,
        )
        .finally(() => {
          settled = true;
        });
      for (let attempt = 0; attempt < 50 && pulls.pulls === 0; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const pressure = stdinPressure(far);
      expect(pressure.max).toBeGreaterThanOrEqual(STDIN_HIGH_WATER_BYTES);
      expect(pulls.pulls).toBeLessThan(FILE_COUNT);
      expect(pressure.max).toBeLessThanOrEqual(STDIN_WINDOW_BYTES);
      await vi.advanceTimersByTimeAsync(BULK_TRANSFER_TIMEOUT_MS + RAW_EXEC_TIMEOUT_GRACE_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      const error = await outcome;
      expect(error).toBeInstanceOf(Error);
      expect(error instanceof Error ? error.message : "").toContain(
        "command timed out after 1800000 ms",
      );
      expect(pulls.returned).toBe(true);
      expect(pressure.max).toBeLessThanOrEqual(STDIN_WINDOW_BYTES);
    } finally {
      vi.useRealTimers();
      await far.close();
    }
  });

  it("rejects when paused stdin errors", async () => {
    const far = await openStdinSocket({ drain: false });
    const source = new PassThrough();
    const exec = far.exec;
    const provider = openProvider(exec);
    const pending = (async () => {
      for await (const _event of provider.run(computer, ["cat"], context.signal, 60_000, source)) {
        // The socket never reports a status; the stdin error must reject the exec.
      }
    })();
    try {
      await vi.waitFor(() => expect(exec).toHaveBeenCalled());
      const pressure = stdinPressure(far);
      const chunk = Buffer.alloc(TAR_CHUNK_BYTES, 3);
      for (let index = 0; index < 32; index += 1) {
        if (pressure.buffered >= STDIN_HIGH_WATER_BYTES) break;
        if (!source.write(chunk)) break;
      }
      await vi.waitFor(() => expect(source.isPaused()).toBe(true));
      expect(pressure.max).toBeLessThanOrEqual(STDIN_WINDOW_BYTES);
      expect(pressure.max).toBeGreaterThanOrEqual(STDIN_HIGH_WATER_BYTES);
      source.destroy(new Error("stdin broke"));
      await expect(pending).rejects.toThrow("stdin broke");
      expect(source.destroyed).toBe(true);
    } finally {
      source.destroy();
      await far.close();
    }
  });

  it("delivers a short stdin in order and then the close frame", async () => {
    const far = await openStdinSocket({ drain: true, keepFrames: true });
    const source = new PassThrough();
    const exec = far.exec;
    const provider = openProvider(exec);
    const pending = (async () => {
      const events = [];
      for await (const event of provider.run(computer, ["cat"], context.signal, 5_000, source)) {
        events.push(event);
      }
      return events;
    })();
    try {
      await vi.waitFor(() => expect(exec).toHaveBeenCalled());
      source.write(Buffer.from("aa"));
      source.write(Buffer.from("bb"));
      source.write(Buffer.from("cc"));
      source.end();
      const events = await pending;
      const pressure = stdinPressure(far);
      const payloads = pressure.frames
        .filter((frame) => frame[0] === 0)
        .map((frame) => frame.subarray(1).toString("utf8"));
      expect(payloads.join("")).toBe("aabbcc");
      expect(pressure.frames.at(-1)).toEqual(Buffer.from([255, 0]));
      expect(events.at(-1)).toEqual({ type: "exit", code: 0 });
    } finally {
      source.destroy();
      await far.close();
    }
  });
});
