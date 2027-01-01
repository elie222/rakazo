import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { USER_DEVICE_CONNECT_PATH } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { getLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { WebSocketServer } from "ws";
import type { UserDeviceClient } from "./user-device-client.js";
import { startUserDeviceClient, USER_DEVICE_MAX_MESSAGE_BYTES } from "./user-device-client.js";

const token = "device-token";
const nodeEnv: Record<string, string> = process.versions.electron
  ? { ELECTRON_RUN_AS_NODE: "1" }
  : {};

interface Frame {
  type: string;
  id: string;
  frame: Record<string, unknown>;
}

describe("user device client", () => {
  let root: string;
  let http: ReturnType<typeof createServer>;
  let wss: WebSocketServer;
  let serverUrl: string;
  let upgrades: IncomingMessage[];
  let reject401: boolean;
  let rejectStatus: number | undefined;
  let refusedBecause: string | undefined;
  let client: UserDeviceClient | undefined;
  let revoked: ReturnType<typeof vi.fn<(reason?: string) => void>>;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "rakazo-device-test-")));
    upgrades = [];
    reject401 = false;
    rejectStatus = undefined;
    refusedBecause = undefined;
    revoked = vi.fn<(reason?: string) => void>();
    http = createServer();
    wss = new WebSocketServer({ noServer: true });
    http.on("upgrade", (request, socket, head) => {
      upgrades.push(request);
      if (rejectStatus !== undefined) {
        socket.end(`HTTP/1.1 ${rejectStatus} Error\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      if (
        reject401 ||
        request.url !== USER_DEVICE_CONNECT_PATH ||
        request.headers.authorization !== `Bearer ${token}`
      ) {
        const why = refusedBecause ? `x-rakazo-device-revoked: ${refusedBecause}\r\n` : "";
        socket.end(`HTTP/1.1 401 Unauthorized\r\n${why}Content-Length: 0\r\n\r\n`);
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        sockets.push(ws);
        wss.emit("connection", ws);
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    serverUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    client?.close();
    client = undefined;
    vi.restoreAllMocks();
    for (const ws of wss.clients) ws.terminate();
    sockets.length = 0;
    wss.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  function start(authorize: () => Promise<boolean> = async () => true) {
    client = startUserDeviceClient({
      serverUrl,
      token,
      root,
      onRevoked: revoked,
      authorize,
      retryMs: { min: 20, max: 40 },
    });
  }
  async function connection(index = 0) {
    while (sockets.length <= index) await once(wss, "connection");
    return sockets[index]!;
  }
  function frames(ws: WebSocket) {
    const received: Frame[] = [];
    ws.on("message", (data) => received.push(JSON.parse(data.toString())));
    return received;
  }
  async function until(check: () => boolean) {
    await vi.waitFor(() => expect(check()).toBe(true), { timeout: 10_000, interval: 10 });
  }

  it("refuses cleartext non-loopback transport before connecting", () => {
    // Keep even the failing base-case reproduction on the local machine.
    const remote = new URL(serverUrl);
    remote.hostname = "0.0.0.0";
    serverUrl = remote.href;
    expect(() => start()).toThrow("Local computer access requires HTTPS or loopback");
    expect(upgrades).toHaveLength(0);
  });

  it("answers older servers when a screen action has an incomplete target", async () => {
    start();
    const ws = await connection();
    const received = frames(ws);
    for (const action of [{ kind: "click" }, { kind: "scroll", direction: "down", y: 0 }]) {
      ws.send(
        JSON.stringify({
          type: "request",
          id: action.kind,
          request: { method: "screenAct", botId: "bot", app: "Notes", actions: [action] },
        }),
      );
    }
    await until(() => received.length === 2);
    for (const id of ["click", "scroll"]) {
      expect(received.find((message) => message.id === id)?.frame).toEqual({
        error: expect.stringContaining(`actions.0: ${id} needs`),
      });
    }
  });

  it("authenticates outbound and streams request frames back by id", async () => {
    start();
    const ws = await connection();
    expect(upgrades[0]!.headers.origin).toBeUndefined();
    const received = frames(ws);
    ws.send(
      JSON.stringify({ type: "request", id: "a", request: { method: "provision", botId: "bot" } }),
    );
    await until(() => received.some((frame) => frame.id === "a" && "done" in frame.frame));
    ws.send(
      JSON.stringify({
        type: "request",
        id: "b",
        request: {
          method: "execute",
          botId: "bot",
          command: { env: nodeEnv, argv: [process.execPath, "-e", "process.stdout.write('hi')"] },
        },
      }),
    );
    await until(() => received.some((frame) => frame.id === "b" && "done" in frame.frame));
    const values = received
      .filter((frame) => frame.id === "b" && "value" in frame.frame)
      .map((frame) => frame.frame.value);
    expect(values).toContainEqual({ type: "stdout", data: "hi" });
    expect(values.at(-1)).toMatchObject({ type: "exit", code: 0 });
  });

  it("checks desktop approval while all browser tunnel slots are occupied", async () => {
    const release = deferred<undefined>();
    const grant = {
      approvedHosts: ["www.example.com"],
      consent: { expectedRevision: null, nonce: "4e951aa7-1a45-4389-acf7-979ff67be227" },
    };
    client = startUserDeviceClient({
      serverUrl,
      token,
      root,
      onRevoked: revoked,
      authorize: async () => false,
      browserEgress: async (botId, hosts) =>
        botId === "busy-bot"
          ? release.promise
          : { hosts: new Set(hosts), signal: new AbortController().signal },
    });
    try {
      const ws = await connection();
      const received = frames(ws);
      for (let index = 0; index <= 32; index++) {
        ws.send(
          JSON.stringify({
            type: "request",
            id: `tunnel-${index}`,
            request: {
              ...grant,
              method: "browserEgress",
              botId: "busy-bot",
              host: "www.example.com",
              ticket: "test-ticket",
            },
          }),
        );
      }
      await until(() =>
        received.some((frame) => frame.id === "tunnel-32" && "error" in frame.frame),
      );
      expect(received.find((frame) => frame.id === "tunnel-32")?.frame.error).toBe(
        "Local computer is busy. Try again shortly.",
      );

      ws.send(
        JSON.stringify({
          type: "request",
          id: "status",
          request: { ...grant, method: "browserEgressStatus", botId: "next-bot" },
        }),
      );
      await until(() => received.some((frame) => frame.id === "status"));
      expect(received.find((frame) => frame.id === "status")?.frame).toEqual({
        value: grant.approvedHosts,
      });
    } finally {
      release.resolve(undefined);
    }
  });

  it("stops a cancelled command without answering for it, and keeps serving", async () => {
    start();
    const ws = await connection();
    const received = frames(ws);
    ws.send(
      JSON.stringify({ type: "request", id: "p", request: { method: "provision", botId: "bot" } }),
    );
    await until(() => received.some((frame) => frame.id === "p" && "done" in frame.frame));
    ws.send(
      JSON.stringify({
        type: "request",
        id: "long",
        request: {
          method: "execute",
          botId: "bot",
          command: {
            env: nodeEnv,
            argv: [process.execPath, "-e", "console.log('started'); setInterval(() => {}, 1000)"],
          },
        },
      }),
    );
    await until(() =>
      received.some(
        (frame) =>
          frame.id === "long" && (frame.frame.value as { type?: string })?.type === "stdout",
      ),
    );
    ws.send(JSON.stringify({ type: "cancel", id: "long" }));
    ws.send(
      JSON.stringify({
        type: "request",
        id: "env",
        request: { method: "environment", botId: "x" },
      }),
    );
    await until(() => received.some((frame) => frame.id === "env" && "done" in frame.frame));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      received.some(
        (frame) => frame.id === "long" && ("done" in frame.frame || "error" in frame.frame),
      ),
    ).toBe(false);
  });

  it("asks before every request and refuses what this computer does not allow", async () => {
    let answer: Deferred<boolean> | undefined;
    const authorize = vi.fn(() => {
      answer = deferred<boolean>();
      return answer.promise;
    });
    start(authorize);
    const ws = await connection();
    const received = frames(ws);
    ws.send(
      JSON.stringify({ type: "request", id: "a", request: { method: "provision", botId: "bot" } }),
    );
    await until(() => authorize.mock.calls.length === 1);
    expect(received).toEqual([]);
    answer?.resolve(false);
    await until(() => received.length === 1);
    expect(received[0]).toEqual({
      type: "frame",
      id: "a",
      frame: {
        error:
          'Not allowed on this computer. In the desktop app, open Settings → Computers and turn on "Let bots use this computer".',
      },
    });

    ws.send(
      JSON.stringify({ type: "request", id: "b", request: { method: "provision", botId: "bot" } }),
    );
    await until(() => authorize.mock.calls.length === 2);
    ws.send(JSON.stringify({ type: "cancel", id: "b" }));
    answer?.resolve(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received.filter((frame) => frame.id === "b")).toEqual([]);
  });

  it("stops running commands and refuses waiting requests on cancelAll, and keeps serving", async () => {
    let answer: Deferred<boolean> | undefined;
    let ask = false;
    start(() => {
      if (!ask) return Promise.resolve(true);
      answer = deferred<boolean>();
      return answer.promise;
    });
    const ws = await connection();
    const received = frames(ws);
    ws.send(
      JSON.stringify({ type: "request", id: "p", request: { method: "provision", botId: "bot" } }),
    );
    await until(() => received.some((frame) => frame.id === "p" && "done" in frame.frame));
    ws.send(
      JSON.stringify({
        type: "request",
        id: "long",
        request: {
          method: "execute",
          botId: "bot",
          command: {
            env: nodeEnv,
            argv: [process.execPath, "-e", "console.log('started'); setInterval(() => {}, 1000)"],
          },
        },
      }),
    );
    await until(() =>
      received.some(
        (frame) =>
          frame.id === "long" && (frame.frame.value as { type?: string })?.type === "stdout",
      ),
    );
    ask = true;
    ws.send(
      JSON.stringify({
        type: "request",
        id: "wait",
        request: { method: "provision", botId: "bot" },
      }),
    );
    await until(() => answer !== undefined);
    client!.cancelAll();
    await until(() => received.some((frame) => frame.id === "long" && "error" in frame.frame));
    await until(() => received.some((frame) => frame.id === "wait"));
    expect(received.find((frame) => frame.id === "wait")?.frame).toEqual({
      error:
        'Not allowed on this computer. In the desktop app, open Settings → Computers and turn on "Let bots use this computer".',
    });
    answer?.resolve(true);
    ask = false;
    ws.send(
      JSON.stringify({
        type: "request",
        id: "env",
        request: { method: "environment", botId: "x" },
      }),
    );
    await until(() => received.some((frame) => frame.id === "env" && "done" in frame.frame));
    expect(received.filter((frame) => frame.id === "wait")).toHaveLength(1);
  });

  it("ignores malformed messages and refuses oversized ones by reconnecting", async () => {
    start();
    const ws = await connection();
    const received = frames(ws);
    ws.send("not json");
    ws.send(JSON.stringify({ type: "request", id: "x", request: { method: "rm", botId: "b" } }));
    ws.send("x".repeat(USER_DEVICE_MAX_MESSAGE_BYTES + 1));
    await connection(1);
    expect(received).toEqual([]);
    expect(revoked).not.toHaveBeenCalled();
  });

  it("reconnects after the connection drops, until closed", async () => {
    start();
    (await connection()).terminate();
    const second = await connection(1);
    client!.close();
    await once(second, "close");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(upgrades).toHaveLength(2);
  });

  it("stops for good when the server revokes the device", async () => {
    const close = vi.fn(async () => {});
    client = startUserDeviceClient({
      serverUrl,
      token,
      root,
      onRevoked: revoked,
      authorize: async () => true,
      screen: { observe: vi.fn(), act: vi.fn(), close },
    });
    const ws = await connection();
    ws.send(JSON.stringify({ type: "revoked" }));
    await once(ws, "close");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(revoked).toHaveBeenCalledWith(undefined);
    client.close();
    expect(close).toHaveBeenCalledOnce();
    expect(upgrades).toHaveLength(1);
  });

  it("passes on that the sign-in which paired the device ended", async () => {
    start();
    const ws = await connection();
    ws.send(JSON.stringify({ type: "revoked", reason: "session-ended" }));
    await until(() => revoked.mock.calls.length === 1);
    expect(revoked).toHaveBeenCalledWith("session-ended");
  });

  it("treats a rejected token as revoked", async () => {
    reject401 = true;
    start();
    await until(() => revoked.mock.calls.length === 1);
    expect(revoked).toHaveBeenCalledWith(undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(upgrades).toHaveLength(1);
  });

  it("passes on why a refused token was revoked, and only a reason it knows", async () => {
    reject401 = true;
    refusedBecause = "session-ended";
    start();
    await until(() => revoked.mock.calls.length === 1);
    expect(revoked).toHaveBeenCalledWith("session-ended");

    client!.close();
    refusedBecause = "something-else";
    start();
    await until(() => revoked.mock.calls.length === 2);
    expect(revoked).toHaveBeenLastCalledWith(undefined);
  });

  it("keeps quiet commands alive with heartbeat frames", async () => {
    start();
    const ws = await connection();
    const received = frames(ws);
    ws.send(
      JSON.stringify({ type: "request", id: "p", request: { method: "provision", botId: "bot" } }),
    );
    await until(() => received.some((frame) => frame.id === "p" && "done" in frame.frame));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      ws.send(
        JSON.stringify({
          type: "request",
          id: "quiet",
          request: {
            method: "execute",
            botId: "bot",
            command: {
              env: nodeEnv,
              argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
            },
          },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      await vi.advanceTimersByTimeAsync(30_000);
      await until(() =>
        received.some((frame) => frame.id === "quiet" && frame.frame.heartbeat === true),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs close context with in-flight count and non-401 unexpected responses", async () => {
    const warn = vi.spyOn(getLogger(), "warn");
    start();
    const ws = await connection();
    const received = frames(ws);
    ws.send(
      JSON.stringify({ type: "request", id: "p", request: { method: "provision", botId: "bot" } }),
    );
    await until(() => received.some((frame) => frame.id === "p" && "done" in frame.frame));
    ws.send(
      JSON.stringify({
        type: "request",
        id: "long",
        request: {
          method: "execute",
          botId: "bot",
          command: {
            env: nodeEnv,
            argv: [process.execPath, "-e", "console.log('started'); setInterval(() => {}, 1000)"],
          },
        },
      }),
    );
    await until(() =>
      received.some(
        (frame) =>
          frame.id === "long" && (frame.frame.value as { type?: string })?.type === "stdout",
      ),
    );
    rejectStatus = 503;
    ws.close(1012, "Server\r\nrestarting");
    await until(() =>
      warn.mock.calls.some(([message]) => message === "user device client socket closed"),
    );
    expect(warn).toHaveBeenCalledWith("user device client socket closed", {
      code: 1012,
      reason: "Server restarting",
      durationMs: expect.any(Number),
      inFlightCount: 1,
    });
    await until(() =>
      warn.mock.calls.some(([message]) => message === "user device client unexpected response"),
    );
    expect(warn).toHaveBeenCalledWith("user device client unexpected response", {
      statusCode: 503,
    });
    expect(revoked).not.toHaveBeenCalled();
  });

  it("logs socket errors when the server is unreachable", async () => {
    const warn = vi.spyOn(getLogger(), "warn");
    await new Promise<void>((resolve) => http.close(() => resolve()));
    start();
    await until(() =>
      warn.mock.calls.some(([message]) => message === "user device client socket error"),
    );
    expect(warn).toHaveBeenCalledWith("user device client socket error", {
      error: expect.any(Error),
    });
  });

  it("refreshes liveness on incoming ping and logs ping timeouts when silent", async () => {
    const warn = vi.spyOn(getLogger(), "warn");
    const silentServer = createServer();
    const silentWss = new WebSocketServer({ noServer: true, autoPong: false });
    const silentSockets: WebSocket[] = [];
    silentServer.on("upgrade", (request, socket, head) => {
      silentWss.handleUpgrade(request, socket, head, (ws) => {
        silentSockets.push(ws);
        silentWss.emit("connection", ws);
      });
    });
    await new Promise<void>((resolve) => silentServer.listen(0, "127.0.0.1", resolve));
    serverUrl = `http://127.0.0.1:${(silentServer.address() as AddressInfo).port}`;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      start();
      while (silentSockets.length < 1) await once(silentWss, "connection");
      const first = silentSockets[0]!;
      // Wait for a pong from the client so its "open" handler has registered the ping interval.
      const ready = once(first, "pong");
      first.ping();
      await ready;

      const pingReceived = once(first, "ping");
      await vi.advanceTimersByTimeAsync(30_000);
      await pingReceived;

      // Incoming server ping refreshes client liveness even without a pong to the client's ping.
      const pingPong = once(first, "pong");
      first.ping();
      await pingPong;
      const secondPing = once(first, "ping");
      await vi.advanceTimersByTimeAsync(30_000);
      await secondPing;
      expect(silentSockets).toHaveLength(1);
      expect(warn).not.toHaveBeenCalledWith("user device client ping timeout", expect.anything());

      // Without any pong, ping, or message, the next interval terminates and logs.
      await vi.advanceTimersByTimeAsync(30_000);
      await until(() =>
        warn.mock.calls.some(([message]) => message === "user device client ping timeout"),
      );
      expect(warn).toHaveBeenCalledWith("user device client ping timeout", {
        durationMs: expect.any(Number),
        inFlightCount: 0,
      });
      while (silentSockets.length < 2) await once(silentWss, "connection");
    } finally {
      vi.useRealTimers();
      client?.close();
      client = undefined;
      for (const ws of silentWss.clients) ws.terminate();
      silentWss.close();
      silentServer.closeAllConnections();
      await new Promise<void>((resolve) => silentServer.close(() => resolve()));
    }
  });
});

it("authenticates the device WebSocket upgrade through the configured proxy", () => {
  const stop = new Error("Captured upgrade before connecting");
  const request = vi.spyOn(https, "request").mockImplementation(() => {
    throw stop;
  });
  const serverUrl = "https://server.example";
  const serverHeaders = vi.fn(() => ({ "x-access-token": "test-only" }));
  try {
    expect(() =>
      startUserDeviceClient({
        serverUrl,
        serverHeaders,
        token,
        root: tmpdir(),
        authorize: async () => false,
        onRevoked: () => undefined,
      }),
    ).toThrow(stop);
    expect(serverHeaders).toHaveBeenCalledWith(
      new URL(USER_DEVICE_CONNECT_PATH, "wss://server.example").href,
    );
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          "x-access-token": "test-only",
          authorization: `Bearer ${token}`,
        }),
      }),
    );
  } finally {
    request.mockRestore();
  }
});
