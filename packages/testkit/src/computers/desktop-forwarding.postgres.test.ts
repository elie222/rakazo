import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import {
  EmailEmulator,
  FakeSandboxProvider,
  migrateJobQueue,
  UserDevices,
  userDeviceForwardSecret,
} from "@rakazo/adapters";
import { startUserDeviceClient } from "@rakazo/adapters/user-device-client";
import type { AppHandles } from "@rakazo/api/app";
import { createApp } from "@rakazo/api/app";
import type { UserDevicePairResponse } from "@rakazo/contracts/user-devices";
import {
  DESKTOP_OBSERVE_DELIVERY_PATH,
  DESKTOP_OBSERVE_GRANT_PATH,
  USER_DEVICE_PAIR_PATH,
} from "@rakazo/contracts/user-devices";
import { withAbort } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { runAsSystem } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionCookieHeader } from "../index.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const encryptionKey = "test-desktop-forwarding-encryption-key";

type ForwardingApi = { handles: AppHandles; server: Server; url: string; dataDir: string };

async function startForwardingApi(): Promise<ForwardingApi> {
  const dataDir = await mkdtemp(join(tmpdir(), "rakazo-desktop-forward-"));
  let handles: AppHandles | undefined;
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => handles!.app.fetch(request),
  }) as Server;
  try {
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    handles = await createApp({
      apiHost: "127.0.0.1",
      port,
      databaseUrl: databaseUrl!,
      encryptionKey,
      dataDir,
      userDevicesEnabled: true,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      sandbox: new FakeSandboxProvider(),
      wakeupDriver: "memory",
      signupsEnabled: "true",
      signupAllowlist: "",
      webOrigin: url,
      authUrl: url,
      email: new EmailEmulator(),
    });
    if (!handles.handleUpgrade) throw new Error("Expected the desktop upgrade handler");
    server.on("upgrade", handles.handleUpgrade);
    return { handles, server, url, dataDir };
  } catch (error) {
    await stopForwardingApi({ handles, server, dataDir });
    throw error;
  }
}

async function stopForwardingApi({
  handles,
  server,
  dataDir,
}: Pick<ForwardingApi, "server" | "dataDir"> & { handles?: AppHandles }) {
  try {
    await handles?.stop();
  } finally {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await rm(dataDir, { recursive: true, force: true });
  }
}

async function pairDesktop(url: string, platform = "linux") {
  const email = `forward-${randomUUID()}@example.test`;
  const account = { email, password: "test-password-123" };
  const post = (path: string, body: object, cookie = "") =>
    fetch(new URL(path, url), {
      method: "POST",
      headers: { "content-type": "application/json", origin: url, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
  expect((await post("/api/auth/sign-up/email", { ...account, name: "Owner" })).status).toBe(200);
  const signIn = await post("/api/auth/sign-in/email", account);
  expect(signIn.status).toBe(200);
  const pair = await post(
    USER_DEVICE_PAIR_PATH,
    { name: "Desktop", platform },
    sessionCookieHeader(signIn),
  );
  expect(pair.status).toBe(201);
  return {
    ...((await pair.json()) as UserDevicePairResponse),
    cookie: sessionCookieHeader(signIn),
  };
}

async function observeFromWorker(userId: string, deviceId: string) {
  const peer = fileURLToPath(new URL("./desktop-forwarding-peer.test-support.ts", import.meta.url));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--conditions=development", "--import", "tsx", peer, userId, deviceId],
    {
      env: { ...process.env, DATABASE_URL: databaseUrl, ENCRYPTION_KEY: encryptionKey },
      timeout: 30_000,
    },
  );
  return JSON.parse(stdout);
}

describe.skipIf(!databaseUrl)("the socket-owning API's private desktop transport", () => {
  let first: ForwardingApi | undefined;
  let second: ForwardingApi | undefined;
  let desktop: ReturnType<typeof startUserDeviceClient> | undefined;
  let reconnected: ReturnType<typeof startUserDeviceClient> | undefined;

  beforeEach(async () => {
    first = await startForwardingApi();
  }, 60_000);

  afterEach(async () => {
    desktop?.close();
    reconnected?.close();
    const apis = [first, second];
    first = undefined;
    second = undefined;
    desktop = undefined;
    reconnected = undefined;
    await Promise.all(apis.map((api) => api && stopForwardingApi(api)));
  }, 60_000);

  it.skipIf(!process.env.DATABASE_MIGRATION_URL).each(["active", "revoked"] as const)(
    "executes the approved observe from chat only while the selected desktop's grant is %s",
    async (grantStatus) => {
      const { handles, url, dataDir } = first!;
      await migrateJobQueue(process.env.DATABASE_MIGRATION_URL!);
      const { token, cookie, userId, deviceId } = await pairDesktop(url, "win32");
      const headers = {
        cookie,
        origin: url,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      const grantUrl = new URL(DESKTOP_OBSERVE_GRANT_PATH, url);
      const state = await fetch(grantUrl, { headers });
      expect(state.status).toBe(200);
      const grant = await fetch(grantUrl, {
        method: "PUT",
        headers: { ...headers, "if-match": state.headers.get("etag")! },
      });
      expect(grant.status).toBe(200);
      const captures: string[] = [];
      desktop = startUserDeviceClient({
        serverUrl: url,
        token,
        root: dataDir,
        onRevoked: vi.fn(),
        async authorize(request) {
          if (request.method !== "screenObserve" || !request.invocationId) return false;
          const response = await fetch(new URL(DESKTOP_OBSERVE_DELIVERY_PATH, url), {
            method: "POST",
            headers,
            body: JSON.stringify(request),
          });
          return response.status === 204;
        },
        screen: {
          async observe(_scope, app) {
            captures.push(app);
            return { app, title: "Fixture window", tree: "Transient accessibility row" };
          },
          act: vi.fn(),
          close: vi.fn(),
        },
      });
      const gateway = new UserDevices({
        prisma: handles.prisma,
        forwardSecret: userDeviceForwardSecret(encryptionKey),
      });
      await vi.waitFor(async () =>
        expect(await gateway.connected(userId, deviceId)).toMatchObject({ deviceId }),
      );
      async function rpc<T>(procedure: string, input: object): Promise<T> {
        const response = await fetch(new URL(`/rpc/${procedure}`, url), {
          method: "POST",
          headers: { origin: url, cookie, "content-type": "application/json" },
          body: JSON.stringify({ json: input }),
        });
        expect(response.status).toBe(200);
        return (await response.json()).json;
      }
      const bot = await rpc<{ id: string }>("bots/create", {
        name: "Observation fixture",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: false,
      });
      const { runId } = await rpc<{ runId: string }>("threads/send", {
        botId: bot.id,
        text: "Look at Notes on my computer",
      });
      const effect = () =>
        runAsSystem("read the observation test effect", () =>
          handles.prisma.externalEffect.findFirst({
            where: { runId, kind: "user_computer_observe" },
            include: { deviceInvocation: true },
          }),
        );
      await vi.waitFor(
        async () =>
          expect((await effect())?.request).toEqual({ app: "Notes", computerId: deviceId }),
        { timeout: 20_000 },
      );
      const card = () =>
        runAsSystem("find the observation approval", () =>
          handles.prisma.message.findFirst({
            where: { runId, blocks: { path: ["0", "kind"], equals: "ask" } },
          }),
        );
      await vi.waitFor(async () => expect(await card()).toBeTruthy(), { timeout: 10_000 });
      expect(captures).toEqual([]);
      if (grantStatus === "revoked") {
        const otherPair = await fetch(new URL(USER_DEVICE_PAIR_PATH, url), {
          method: "POST",
          headers: { origin: url, cookie, "content-type": "application/json" },
          body: JSON.stringify({ name: "Second desktop", platform: "win32" }),
        });
        expect(otherPair.status).toBe(201);
        const other = (await otherPair.json()) as UserDevicePairResponse;
        const otherHeaders = { ...headers, authorization: `Bearer ${other.token}` };
        const otherState = await fetch(grantUrl, { headers: otherHeaders });
        const enabled = await fetch(grantUrl, {
          method: "PUT",
          headers: { ...otherHeaders, "if-match": otherState.headers.get("etag")! },
        });
        expect(enabled.status).toBe(200);
        reconnected = startUserDeviceClient({
          serverUrl: url,
          root: dataDir,
          token: other.token,
          onRevoked: vi.fn(),
          authorize: async () => {
            captures.push("Unexpected second desktop request");
            return false;
          },
        });
        await vi.waitFor(async () =>
          expect(await gateway.connected(userId, other.deviceId)).toBeTruthy(),
        );
        expect((await fetch(grantUrl, { method: "DELETE", headers })).ok).toBe(true);
      }
      await rpc("threads/answer", {
        botId: bot.id,
        runId,
        messageId: (await card())!.id,
        answer: "allow",
      });
      if (grantStatus === "revoked") {
        await vi.waitFor(
          async () =>
            expect(await effect()).toMatchObject({
              status: "completed",
              result: { outcome: "not_started" },
              deviceInvocation: null,
            }),
          { timeout: 20_000 },
        );
        expect(captures).toEqual([]);
        return;
      }
      await vi.waitFor(
        async () =>
          expect(await effect()).toMatchObject({
            status: "completed",
            result: { app: "Notes", title: "Fixture window" },
            deviceInvocation: {
              deviceId,
              action: "user_computer_observe",
              actionVersion: 1,
              desktopReceivedAt: expect.any(Date),
            },
          }),
        { timeout: 20_000 },
      );
      expect((await effect())?.result).toEqual({ app: "Notes", title: "Fixture window" });
      expect(captures).toEqual(["Notes"]);
    },
    60_000,
  );

  it("delivers a worker request, cancellation and session-ended disconnect over HTTP to the paired client", async () => {
    if (!first) throw new Error("Expected the first API");
    const { handles, url, dataDir } = first;
    const { token, userId, deviceId } = await pairDesktop(url);

    const started = deferred();
    const stopped = deferred();
    const revoked = vi.fn();
    const stalled = deferred<{ app: string; tree: string }>();
    const authorize = vi.fn(async () => true);
    desktop = startUserDeviceClient({
      serverUrl: url,
      token,
      root: dataDir,
      authorize,
      onRevoked: revoked,
      screen: {
        async observe({ signal }, app, options) {
          if (options?.query !== "hold") return { app, tree: "Synthetic document" };
          started.resolve();
          try {
            return await withAbort(stalled.promise, signal);
          } finally {
            if (signal.aborted) stopped.resolve();
          }
        },
        act: vi.fn(),
        close: vi.fn(),
      },
    });
    // Same gateway construction as the Worker: no socket hub and no injected fetch.
    const remote = new UserDevices({
      prisma: handles.prisma,
      forwardSecret: userDeviceForwardSecret(encryptionKey),
    });
    await vi.waitFor(async () =>
      expect(await remote.connected(userId, deviceId)).toMatchObject({ deviceId }),
    );
    const request = { method: "screenObserve", botId: "test-bot", app: "Fixture" } as const;
    expect(await observeFromWorker(userId, deviceId)).toEqual([
      { app: "Fixture", tree: "Synthetic document" },
    ]);

    const controller = new AbortController();
    const pending = remote
      .request(userId, { ...request, query: "hold" }, controller.signal, deviceId)
      [Symbol.asyncIterator]()
      .next();
    await started.promise;
    const rejected = expect(pending).rejects.toThrow("Stopped by caller");
    controller.abort(new Error("Stopped by caller"));
    await rejected;
    await stopped.promise;
    expect(authorize).toHaveBeenCalledTimes(2);
    await remote.disconnect(deviceId, "session-ended");
    await vi.waitFor(() => expect(revoked).toHaveBeenCalledWith("session-ended"));
    await vi.waitFor(async () => expect(await remote.connected(userId, deviceId)).toBeNull());
  }, 60_000);

  it("forwards file bytes and command events through the paired Desktop runner", async () => {
    if (!first) throw new Error("Expected the first API");
    const { handles, url, dataDir } = first;
    const { userId, deviceId, token } = await pairDesktop(url);
    const authorize = vi.fn(async () => true);
    desktop = startUserDeviceClient({
      serverUrl: url,
      token,
      root: dataDir,
      authorize,
      onRevoked: vi.fn(),
    });
    const remote = new UserDevices({
      prisma: handles.prisma,
      forwardSecret: userDeviceForwardSecret(encryptionKey),
    });
    await vi.waitFor(async () =>
      expect(await remote.connected(userId, deviceId)).toMatchObject({ deviceId }),
    );
    const request = async <T>(input: Parameters<UserDevices["request"]>[1]) => {
      const results: T[] = [];
      for await (const value of remote.request<T>(
        userId,
        input,
        AbortSignal.timeout(15_000),
        deviceId,
      ))
        results.push(value);
      return results;
    };
    const botId = "test-bot";
    await request({ method: "provision", botId });
    const content = Buffer.from([0, 7, 128, 255]).toString("base64");
    expect(
      await request({ method: "writeFile", botId, file: { path: "fixture.bin", content } }),
    ).toEqual([null]);
    expect(await request({ method: "readFile", botId, path: "fixture.bin" })).toEqual([content]);
    const events = await request<{ type: string; data?: string }>({
      method: "execute",
      botId,
      command: {
        argv: [
          process.execPath,
          "-e",
          "process.stdout.write(String(123)); process.stderr.write(String(456))",
        ],
        timeoutMs: 5_000,
      },
    });
    expect(
      events
        .filter((event) => event.type === "stdout")
        .map((event) => event.data)
        .join(""),
    ).toBe("123");
    expect(
      events
        .filter((event) => event.type === "stderr")
        .map((event) => event.data)
        .join(""),
    ).toBe("456");
    expect(events.at(-1)).toEqual({ type: "exit", code: 0 });
    expect(authorize).toHaveBeenCalledTimes(4);
  }, 60_000);

  it("routes to the new socket owner after a paired Desktop reconnects and the old API stops", async () => {
    if (!first) throw new Error("Expected the first API");
    const next = await startForwardingApi();
    second = next;
    const { token, userId, deviceId } = await pairDesktop(first.url);
    const connect = (api: ForwardingApi, tree: string, authorize: () => Promise<boolean>) =>
      startUserDeviceClient({
        serverUrl: api.url,
        token,
        root: api.dataDir,
        onRevoked: vi.fn(),
        authorize,
        screen: {
          observe: async (_context, app) => ({ app, tree }),
          act: vi.fn(),
          close: vi.fn(),
        },
      });
    const connection = () =>
      runAsSystem("read the test Desktop connection", () =>
        next.handles.prisma.userDeviceConnection.findUnique({
          where: { deviceId },
          select: { address: true, connectionId: true },
        }),
      );
    const authorizeFirst = vi.fn(async () => true);
    const authorizeSecond = vi.fn(async () => true);
    desktop = connect(first, "first owner", authorizeFirst);
    await vi.waitFor(async () => expect((await connection())?.address).toBe(first!.url));
    const original = await connection();
    expect(await observeFromWorker(userId, deviceId)).toEqual([
      { app: "Fixture", tree: "first owner" },
    ]);

    reconnected = connect(next, "second owner", authorizeSecond);
    await vi.waitFor(async () => expect((await connection())?.address).toBe(next.url));
    const replacement = await connection();
    expect(replacement?.connectionId).not.toBe(original?.connectionId);
    expect(await observeFromWorker(userId, deviceId)).toEqual([
      { app: "Fixture", tree: "second owner" },
    ]);

    await stopForwardingApi(first);
    first = undefined;
    desktop.close();
    desktop = undefined;
    expect(await connection()).toEqual(replacement);
    expect(await observeFromWorker(userId, deviceId)).toEqual([
      { app: "Fixture", tree: "second owner" },
    ]);
    expect(authorizeFirst).toHaveBeenCalledTimes(1);
    expect(authorizeSecond).toHaveBeenCalledTimes(2);
  }, 120_000);
});
