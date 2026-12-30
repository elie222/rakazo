import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer, IncomingMessage, request } from "node:http";
import type { AddressInfo } from "node:net";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { PHONE_CALL_ROUTES } from "@rakazo/adapters";
import { USER_DEVICE_CONNECT_PATH } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  allowDeviceDrain,
  allowPhoneHandover,
  RUN_DRAIN_SIGNAL,
  trackConnections,
} from "./drain.js";

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.closeAllConnections();
});

function start(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  servers.push(server);
  const drain = trackConnections(server);
  return new Promise<{ port: number; drain: typeof drain }>((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ port: (server.address() as AddressInfo).port, drain }),
    ),
  );
}

function get(port: number, accept?: string, path = "/") {
  return new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const req = request(
      { port, path, host: "127.0.0.1", headers: accept ? { accept } : {} },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("trackConnections", () => {
  it("lets a slow request finish while a stream closes at once", async () => {
    let release = () => {};
    let arrived = 0;
    const { port, drain } = await start((req, res) => {
      arrived += 1;
      if (req.headers.accept === "text/event-stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: hello\n\n");
        return;
      }
      release = () => res.end("done");
    });
    const stream = get(port, "text/event-stream");
    const slow = get(port);
    await vi.waitFor(() => expect(arrived).toBe(2));

    const drained = drain(5_000);
    await expect(stream).rejects.toThrow();
    release();
    await expect(slow).resolves.toEqual({ status: 200, body: "done" });
    await drained;
  });

  it("leaves authenticated media sockets to the phone bridge while closing other upgrades", async () => {
    const server = createServer();
    const drain = trackConnections(server);
    function upgrade(path: string) {
      const socket = new Socket();
      const req = new IncomingMessage(socket);
      req.url = path;
      server.emit("connection", socket);
      server.emit("upgrade", req, socket, Buffer.alloc(0));
      return socket;
    }
    const call = upgrade(PHONE_CALL_ROUTES.media);
    allowPhoneHandover(call);
    const unauthenticated = upgrade(PHONE_CALL_ROUTES.media);
    const other = upgrade("/other");
    const closed = drain(5_000);
    expect(unauthenticated.destroyed).toBe(true);
    expect(other.destroyed).toBe(true);
    expect(call.destroyed).toBe(false);
    call.destroy();
    await closed;
  });

  it("leaves authenticated device sockets open during deploy drain until closed or aborted", async () => {
    const server = createServer();
    const drain = trackConnections(server);
    function upgrade(path: string) {
      const socket = new Socket();
      const req = new IncomingMessage(socket);
      req.url = path;
      server.emit("connection", socket);
      server.emit("upgrade", req, socket, Buffer.alloc(0));
      return socket;
    }
    const device = upgrade(USER_DEVICE_CONNECT_PATH);
    allowDeviceDrain(device);
    const unauthenticated = upgrade(USER_DEVICE_CONNECT_PATH);
    const deploy = new AbortController();
    const closed = drain(5_000, deploy.signal);
    expect(unauthenticated.destroyed).toBe(true);
    expect(device.destroyed).toBe(false);
    deploy.abort();
    expect(device.destroyed).toBe(true);
    await closed;

    // Without a deploy signal (SIGTERM), device sockets close immediately.
    const immediateServer = createServer();
    const immediateDrain = trackConnections(immediateServer);
    const immediateDevice = new Socket();
    const req = new IncomingMessage(immediateDevice);
    req.url = USER_DEVICE_CONNECT_PATH;
    immediateServer.emit("connection", immediateDevice);
    immediateServer.emit("upgrade", req, immediateDevice, Buffer.alloc(0));
    allowDeviceDrain(immediateDevice);
    const immediateClosed = immediateDrain(5_000);
    expect(immediateDevice.destroyed).toBe(true);
    await immediateClosed;
  });

  it("flushes a buffered reply when another request finishes during shutdown", async () => {
    const replies = new Map<string, ServerResponse>();
    const { port, drain } = await start((req, res) => {
      replies.set(req.url ?? "", res);
    });
    const clients = Promise.all([get(port), get(port, "*/*", "/large")]);
    await vi.waitFor(() => expect(replies.size).toBe(2));

    const drained = drain(5_000);
    const payload = Buffer.alloc(8 * 1024 * 1024, "a");
    replies.get("/")?.end("done");
    replies.get("/large")?.end(payload);
    const [small, large] = await clients;
    expect(small.body).toBe("done");
    expect(large.body).toHaveLength(payload.length);
    await drained;
  });

  it("lets a subscription still checking authorization return its error during a deploy", async () => {
    let pending: ServerResponse | undefined;
    const { port, drain } = await start((_req, res) => {
      pending = res;
    });
    const reply = get(port, "*/*", "/rpc/notifications/subscribe");
    await vi.waitFor(() => expect(pending).toBeDefined());
    const drained = drain(5_000, new AbortController().signal);
    pending?.writeHead(401).end("unauthorized");
    await expect(reply).resolves.toEqual({ status: 401, body: "unauthorized" });
    await drained;
  });

  it("closes a subscription that finishes authorization after the drain starts", async () => {
    let authorize: (() => void) | undefined;
    const { port, drain } = await start((_req, res) => {
      authorize = () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: hello\n\n");
      };
    });
    const client = get(port, "*/*", "/rpc/threads/subscribe");
    await vi.waitFor(() => expect(authorize).toBeDefined());
    const drained = drain(20_000, new AbortController().signal);
    authorize?.();
    await expect(client).rejects.toThrow();
    await drained;
  });

  it.each(["deploy", "rollback", "natural end", "replica stop"])(
    "staggers reconnecting RPC feeds on reused sockets during %s",
    async (mode) => {
      const responses: ServerResponse[] = [];
      const previousStreams = new Set<ServerResponse["socket"]>();
      const { port, drain } = await start((req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (req.url === "/events") {
          previousStreams.add(req.socket);
          res.end("data: done\n\n");
          return;
        }
        res.write("data: hello\n\n");
        responses.push(res);
      });
      const feeds = [
        ["/rpc/notifications/subscribe", "*/*"],
        ["/rpc/threads/subscribe?cursor=1", "*/*"],
        ["/rpc/notifications/subscribeCalls", "text/event-stream"],
        ["/rpc/pages/followSource", "*/*"],
      ] as const;
      await Promise.all(feeds.map(() => get(port, "text/event-stream", "/events")));
      const clients = Promise.allSettled(feeds.map(([path, accept]) => get(port, accept, path)));
      await vi.waitFor(() => expect(responses).toHaveLength(feeds.length));
      expect(responses.every((res) => previousStreams.has(res.socket))).toBe(true);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const deploy = new AbortController();
        const drained = drain(20_000, mode === "replica stop" ? undefined : deploy.signal);
        expect(responses.filter((res) => res.socket?.destroyed)).toHaveLength(1);
        if (mode === "natural end") {
          for (const res of responses) if (!res.destroyed) res.end("data: done\n\n");
          expect(await clients).toContainEqual({
            status: "fulfilled",
            value: { status: 200, body: "data: hello\n\ndata: done\n\n" },
          });
        } else if (mode === "rollback") deploy.abort();
        else {
          for (let count = 2; count <= feeds.length; count++) {
            vi.advanceTimersByTime((mode === "replica stop" ? 5_000 : 20_000) / feeds.length);
            expect(responses.filter((res) => res.destroyed)).toHaveLength(count);
          }
        }
        expect(responses.every((res) => res.destroyed)).toBe(true);
        await drained;
        await clients;
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("cuts off requests still running when the grace period ends", async () => {
    let arrived = 0;
    const { port, drain } = await start(() => {
      arrived += 1;
    });
    const hung = get(port);
    await vi.waitFor(() => expect(arrived).toBe(1));

    await drain(100);
    await expect(hung).rejects.toThrow();
  });
});

describe("RUN_DRAIN_SIGNAL", () => {
  it("is the signal the app image tells the deploy to send", () => {
    const dockerfile = readFileSync(
      fileURLToPath(new URL("../../../../infra/compose/Dockerfile", import.meta.url)),
      "utf8",
    );
    expect(dockerfile).toContain(`LABEL org.rakazo.run-drain-signal=${RUN_DRAIN_SIGNAL}\n`);
  });
});
