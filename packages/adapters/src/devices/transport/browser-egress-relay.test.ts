import { once } from "node:events";
import { createServer } from "node:http";
import { Duplex } from "node:stream";
import { BROWSER_EGRESS_BROWSER_PATH, BROWSER_EGRESS_DESKTOP_PATH } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { createWebSocketStream, WebSocket } from "ws";
import type { UserDeviceGateway } from "../../computers/host/user-device-protocol.js";
import {
  bridgeBrowserEgressStreams,
  createBrowserEgressRelay,
  openBrowserEgressSocket,
} from "./browser-egress-relay.js";
import { BROWSER_EGRESS_SETUP_MS, browserEgressTickets } from "./browser-egress-ticket.js";

const secret = "test-browser-relay-key";
const BROWSER_EGRESS_HOST_HEADER = "x-rakazo-egress-host";
const host = "www.example.com";
const grant = {
  kind: "browser",
  userId: "user-example",
  spaceId: "space-example",
  botId: "bot-example",
  deviceId: "device-example",
  runId: "run-example",
  hosts: [host],
  revision: "24686078-c41e-4994-bdaa-5dd3721869bd",
  consent: { expectedRevision: null, nonce: "4e951aa7-1a45-4389-acf7-979ff67be227" },
  fence: 8,
} as const;

async function listen(
  devices: Pick<UserDeviceGateway, "request">,
  overrides: Partial<Parameters<typeof createBrowserEgressRelay>[0]> = {},
) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const address = `http://127.0.0.1:${port}`;
  const relay = createBrowserEgressRelay({
    secret,
    address,
    devices,
    authorize: async () => Date.now() + 10_000,
    ...overrides,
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

const token = () => browserEgressTickets(secret).sign({ ...grant, hosts: [...grant.hosts] });

afterEach(() => vi.useRealTimers());

it.each([
  { reason: "revocation", notify: true, pending: false, leaseMs: 300_000, advanceMs: 0 },
  {
    reason: "revocation without notification",
    notify: false,
    pending: false,
    leaseMs: 300_000,
    advanceMs: 50_000,
  },
  {
    reason: "unverified consent expiry",
    notify: false,
    pending: true,
    leaseMs: 300_000,
    advanceMs: 60_000,
  },
  {
    reason: "unverified lease expiry",
    notify: true,
    pending: true,
    leaseMs: 10_000,
    advanceMs: 10_000,
  },
])(
  "bridges the selected desktop and closes on $reason",
  async ({ notify, pending, leaseMs, advanceMs }) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let allowed = true;
    const renewal = deferred<number | null>();
    let changed: (() => void) | undefined;
    const expiry = Date.now() + leaseMs;
    const joinServer = await listen({
      request() {
        throw new Error("Unexpected local control request");
      },
    });
    const browserServer = await listen(
      {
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
      },
      {
        authorize: async () => (allowed ? expiry : pending ? renewal.promise : null),
        async followChanges(_grant, check) {
          changed = check;
        },
      },
    );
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
      const closed = once(browser, "close");
      allowed = false;
      if (notify) changed?.();
      if (advanceMs) await vi.advanceTimersByTimeAsync(advanceMs);
      await closed;
    } finally {
      renewal.resolve(null);
      browser.terminate();
      await Promise.all([browserServer.close(), joinServer.close()]);
    }
  },
);

it("keeps a quiet tunnel open while its owner is active", async () => {
  vi.useFakeTimers();
  const abort = new AbortController();
  const left = new Duplex({ read() {} });
  const right = new Duplex({ read() {} });
  const closed = bridgeBrowserEgressStreams(left, right, abort.signal);

  await vi.advanceTimersByTimeAsync(65_000);
  expect(left.destroyed).toBe(false);
  expect(right.destroyed).toBe(false);

  abort.abort();
  await closed;
});

it("applies the tunnel setup deadline to the initial authorization", async () => {
  const authorizing = deferred();
  const authorization = deferred<number>();
  const timeout = new AbortController();
  const server = await listen(
    {
      request() {
        throw new Error("A pending authorization must not reach a desktop");
      },
    },
    {
      authorize() {
        authorizing.resolve();
        return authorization.promise;
      },
    },
  );
  const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
  const browser = new WebSocket(server.url(BROWSER_EGRESS_BROWSER_PATH), {
    headers: { authorization: `Bearer ${token()}`, [BROWSER_EGRESS_HOST_HEADER]: host },
  });
  browser.on("error", () => undefined);
  const closed = new Promise<void>((resolve) => browser.once("close", () => resolve()));
  try {
    await authorizing.promise;
    expect(deadline).toHaveBeenCalledWith(BROWSER_EGRESS_SETUP_MS);
    timeout.abort();
    await closed;
  } finally {
    deadline.mockRestore();
    authorization.resolve(Date.now() + 10_000);
    browser.terminate();
    await server.close();
  }
});

it("drains queued response bytes after the sending stream closes normally", async () => {
  const abort = new AbortController();
  const pending = deferred<() => void>();
  const source = new Duplex({ read() {} });
  const destination = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      expect(chunk).toEqual(Buffer.from("last response bytes"));
      pending.resolve(callback);
    },
    final(callback) {
      this.push(null);
      callback();
    },
  });
  const sourceClosed = once(source, "close");
  const drained = bridgeBrowserEgressStreams(source, destination, abort.signal);
  source.push(Buffer.from("last response bytes"));
  source.push(null);
  source.end();
  const written = await pending.promise;
  try {
    await sourceClosed;
    expect(destination.destroyed).toBe(false);
    written();
    await drained;
    expect(destination.writableFinished).toBe(true);
  } finally {
    abort.abort();
    await drained;
  }
});

it("delivers the full response across API replicas when the site closes", async () => {
  const chunks = [Buffer.alloc(64 * 1024, 1), Buffer.alloc(64 * 1024, 2)];
  const joinServer = await listen({
    request() {
      throw new Error("Unexpected local control request");
    },
  });
  const browserServer = await listen({
    async *request(_userId, request, signal) {
      if (request.method !== "browserEgress") throw new Error("Wrong method");
      const join = await openBrowserEgressSocket(
        joinServer.url(BROWSER_EGRESS_DESKTOP_PATH),
        request.ticket,
        signal,
      );
      const site = new Duplex({ read() {} });
      const transfer = bridgeBrowserEgressStreams(site, createWebSocketStream(join), signal);
      for (const chunk of chunks) site.push(chunk);
      site.push(null);
      site.end();
      await transfer;
      yield* [];
    },
  });
  const browser = new WebSocket(browserServer.url(BROWSER_EGRESS_BROWSER_PATH), {
    headers: { authorization: `Bearer ${token()}`, [BROWSER_EGRESS_HOST_HEADER]: host },
  });
  try {
    const received: Buffer[] = [];
    browser.on("message", (data: Buffer) => received.push(data));
    await once(browser, "close");
    expect(Buffer.concat(received)).toEqual(Buffer.concat(chunks));
  } finally {
    browser.terminate();
    await Promise.all([browserServer.close(), joinServer.close()]);
  }
});

it("rejects invalid credentials and unapproved hosts before reaching a device", async () => {
  let requested = false;
  const server = await listen({
    async *request() {
      requested = true;
      yield* [];
    },
  });
  try {
    for (const [credential, requestedHost, status] of [
      ["invalid-credential", host, 401],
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

it("expires desktop invitations for private TLS listeners", () => {
  const tickets = browserEgressTickets(secret);
  const invite = {
    kind: "desktop",
    id: "78ed3162-5027-413e-9c56-2bfa13fbc3a4",
    address: "https://private.example.test",
    expiresAt: 123,
  } as const;
  const header = `Bearer ${tickets.sign(invite)}`;
  expect(tickets.verify(header, 122)).toEqual(invite);
  expect(tickets.verify(header, 123)).toBeUndefined();
});
