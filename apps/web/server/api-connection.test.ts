import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { USER_DEVICE_CONNECT_PATH } from "@rakazo/contracts";
import { preview } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { apiProxy } from "./api-proxy.js";
import { createWebServer } from "./standalone-server.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function listen(server: http.Server, port = 0) {
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return (server.address() as AddressInfo).port;
}

/** A port nothing listens on, calling back as each connection to it is refused. */
async function refusingPort(onRefused: (port: number, count: number) => void) {
  const placeholder = http.createServer();
  await new Promise<void>((resolve) => placeholder.listen(0, "127.0.0.1", resolve));
  const { port } = placeholder.address() as AddressInfo;
  await new Promise((resolve) => placeholder.close(resolve));
  let count = 0;
  const watch = (message: unknown) => {
    (message as { socket: Socket }).socket.on("error", (error) => {
      if ("port" in error && error.port === port) onRefused(port, ++count);
    });
  };
  subscribe("net.client.socket", watch);
  cleanup.push(() => unsubscribe("net.client.socket", watch));
  return port;
}

async function buildRoot() {
  const root = await mkdtemp(path.join(tmpdir(), "rakazo-api-connection-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "dist"));
  await writeFile(path.join(root, "dist", "index.html"), "<!doctype html>");
  return root;
}

const servers = {
  "vite preview": async (target: string) => {
    const server = await preview({
      root: await buildRoot(),
      configFile: false,
      logLevel: "silent",
      preview: { host: "127.0.0.1", port: 0, proxy: apiProxy(target, () => true) },
    });
    cleanup.push(() => server.close());
    return (server.httpServer.address() as AddressInfo).port;
  },
  "standalone server": async (target: string) =>
    listen(
      createWebServer(await buildRoot(), {
        API_PROXY_TARGET: target,
        SCREEN_PROXY_SECRET: "test-screen-proxy-secret-0123456789abcdef",
      }),
    ),
};

function send(port: number, options: http.RequestOptions, body: string, end = true) {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, ...options });
    cleanup.push(() => request.destroy());
    request.on("error", reject);
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode, body: "" });
    });
    request.on("response", async (response) => {
      let received = "";
      for await (const chunk of response) received += chunk;
      resolve({ status: response.statusCode, body: received });
    });
    if (end) request.end(body);
    else request.write(body);
  });
}

describe.each(Object.entries(servers))("%s", (_name, startWeb) => {
  it("delivers an upload and a device socket once the API accepts connections", async () => {
    const received: string[] = [];
    const api = http.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      received.push(body);
      res.end(String(req.headers["x-forwarded-for"]));
    });
    api.on("upgrade", (_req, socket) => {
      socket.end(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
      );
    });
    let refused = 0;
    const apiPort = await refusingPort((port, count) => {
      refused = count;
      // Both requests were refused before the API starts.
      if (count === 2) void listen(api, port);
    });
    const web = await startWeb(`http://127.0.0.1:${apiPort}`);

    const upload = "x".repeat(300_000);
    const [posted, upgraded] = await Promise.all([
      send(web, { method: "POST", path: "/api/upload" }, upload),
      send(
        web,
        {
          path: USER_DEVICE_CONNECT_PATH,
          headers: { Connection: "Upgrade", Upgrade: "websocket" },
        },
        "",
      ),
    ]);

    expect(posted).toEqual({ status: 200, body: "127.0.0.1" });
    expect(upgraded.status).toBe(101);
    expect(received).toEqual([upload]);
    expect(refused).toBeGreaterThanOrEqual(2);
  });

  it("answers 502 after a few refused connections", async () => {
    let refused = 0;
    const apiPort = await refusingPort((_port, count) => {
      refused = count;
    });
    const web = await startWeb(`http://127.0.0.1:${apiPort}`);

    expect(await send(web, { path: "/rpc/ping" }, "")).toEqual({ status: 502, body: "" });
    expect(refused).toBe(4);
  });

  it("never sends a request again once the API received part of it", async () => {
    let requests = 0;
    const api = http.createServer((req) => {
      requests += 1;
      req.on("error", () => {});
      req.once("data", () => req.socket.resetAndDestroy());
    });
    const web = await startWeb(`http://127.0.0.1:${await listen(api)}`);

    const answer = await send(web, { method: "POST", path: "/rpc/send" }, "partial", false);
    expect(answer.status).toBe(502);
    expect(requests).toBe(1);
  });
});
