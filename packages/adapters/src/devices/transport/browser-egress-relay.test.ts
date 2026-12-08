import { once } from "node:events";
import { createServer } from "node:http";
import { Duplex } from "node:stream";
import { BROWSER_EGRESS_BROWSER_PATH, BROWSER_EGRESS_DESKTOP_PATH } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { createWebSocketStream, WebSocket } from "ws";
import type { UserDeviceGateway } from "../../computers/host/user-device-protocol.js";
import {
  bridgeBrowserEgressStreams,
  createBrowserEgressRelay,
  openBrowserEgressSocket,
} from "./browser-egress-relay.js";
import { browserEgressTickets } from "./browser-egress-ticket.js";

const secret = "test-browser-relay-key";
const BROWSER_EGRESS_HOST_HEADER = "x-rakazo-egress-host";
const host = "www.example.com";
const grant = {
  kind: "browser",
  userId: "user-example",
  botId: "bot-example",
  deviceId: "device-example",
  runId: "run-example",
  hosts: [host],
  fence: 8,
} as const;

async function listen(devices: Pick<UserDeviceGateway, "request">, allowed = true) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const address = `http://127.0.0.1:${port}`;
  const relay = createBrowserEgressRelay({
    secret,
    address,
    devices,
    authorize: async () => allowed,
  });
  server.on("upgrade", (request, socket, head) => {
    if (!relay.handleUpgrade(request, socket, head)) socket.destroy();
  });
  return {
    url: (path: string) => new URL(path, `ws://127.0.0.1:${port}`),
    close: async () => {
      relay.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const token = (expiresAt = Date.now() + 10_000) =>
  browserEgressTickets(secret).sign({ ...grant, hosts: [...grant.hosts], expiresAt });

it("bridges only an authorized browser to the selected desktop, even across API processes", async () => {
  const joinServer = await listen({
    request() {
      throw new Error("Unexpected local control request");
    },
  });
  const browserServer = await listen({
    async *request(userId, request, signal, deviceId) {
      expect(userId).toBe(grant.userId);
      expect(deviceId).toBe(grant.deviceId);
      expect(request.method).toBe("browserEgress");
      if (request.method !== "browserEgress") throw new Error("Wrong method");
      expect(request.host).toBe(host);
      const join = await openBrowserEgressSocket(
        joinServer.url(BROWSER_EGRESS_DESKTOP_PATH),
        request.ticket,
        signal,
      );
      const echo = new Duplex({
        read() {},
        write(data, _encoding, callback) {
          this.push(data);
          callback();
        },
      });
      await bridgeBrowserEgressStreams(echo, createWebSocketStream(join), signal);
      yield* [];
    },
  });
  const browser = new WebSocket(browserServer.url(BROWSER_EGRESS_BROWSER_PATH), {
    headers: {
      authorization: `Bearer ${token()}`,
      [BROWSER_EGRESS_HOST_HEADER]: host,
    },
  });
  try {
    await once(browser, "open");
    const received = once(browser, "message");
    browser.send(Buffer.from("opaque browser data"));
    expect((await received)[0]).toEqual(Buffer.from("opaque browser data"));
  } finally {
    browser.terminate();
    await Promise.all([browserServer.close(), joinServer.close()]);
  }
});

it("rejects expired credentials and unapproved hosts before reaching a device", async () => {
  let requested = false;
  const server = await listen({
    async *request() {
      requested = true;
      yield* [];
    },
  });
  try {
    for (const [credential, requestedHost, status] of [
      [token(0), host, 401],
      [token(), "other.example.com", 403],
    ] as const) {
      const client = new WebSocket(server.url(BROWSER_EGRESS_BROWSER_PATH), {
        headers: {
          authorization: `Bearer ${credential}`,
          [BROWSER_EGRESS_HOST_HEADER]: requestedHost,
        },
      });
      const [request, response] = await once(client, "unexpected-response");
      expect(response.statusCode).toBe(status);
      request.destroy();
    }
    expect(requested).toBe(false);
  } finally {
    await server.close();
  }
});
