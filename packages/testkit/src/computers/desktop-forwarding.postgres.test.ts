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
import type { AdapterContext, AgentRunRequest } from "@rakazo/adapter-kit";
import {
  DESKTOP_WRITE_UNGRANTED_REVISION,
  EmailEmulator,
  FakeSandboxProvider,
  migrateJobQueue,
  ScriptedAgentRuntime,
  UserDevices,
  userDeviceForwardSecret,
} from "@rakazo/adapters";
import { startUserDeviceClient } from "@rakazo/adapters/user-device-client";
import type { AppHandles } from "@rakazo/api/app";
import { createApp } from "@rakazo/api/app";
import { MessageBlock } from "@rakazo/contracts";
import type { UserDevicePairResponse } from "@rakazo/contracts/user-devices";
import {
  DESKTOP_INVOCATIONS_HEADER,
  desktopActionPaths,
  USER_DEVICE_PAIR_PATH,
  USER_DEVICE_PATH,
} from "@rakazo/contracts/user-devices";
import { withAbort } from "@rakazo/core";
import { sandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { deferred } from "@rakazo/core/test-async";
import { runAsSystem } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionCookieHeader } from "../index.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const encryptionKey = "test-desktop-forwarding-encryption-key";

const shellFixturePrompt = "Run the output fixture on my paired computer";
const shellFixtureArgs = {
  command:
    process.platform === "win32"
      ? '[Console]::Out.Write("fixture-out"); [Console]::Error.Write("fixture-err"); exit 7'
      : "printf fixture-out; printf fixture-err >&2; exit 7",
};
class DesktopFixtureRuntime extends ScriptedAgentRuntime {
  override run(request: AgentRunRequest, context?: Partial<AdapterContext>) {
    if (!request.prompt.includes(shellFixturePrompt)) return super.run(request, context);
    return super.run(
      {
        ...request,
        script: [
          { toolCalls: [{ name: "user_computer_shell", args: shellFixtureArgs }], complete: true },
        ],
      },
      context,
    );
  }
}

type ForwardingApi = { handles: AppHandles; server: Server; url: string; dataDir: string };

async function startForwardingApi(forwardHost?: string): Promise<ForwardingApi> {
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
      userDeviceForwardOrigin: forwardHost && `http://${forwardHost}:${port}`,
      databaseUrl: databaseUrl!,
      encryptionKey,
      dataDir,
      userDevicesEnabled: true,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      runtime: new DesktopFixtureRuntime(),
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

  it("keeps a configured write closed when its explicitly selected pairing becomes invalid", async () => {
    const { url, handles } = first!;
    const { token, cookie, userId, deviceId } = await pairDesktop(url, "linux");
    const response = await fetch(new URL(desktopActionPaths.execute.grant, url), {
      method: "PUT",
      headers: { cookie, origin: url, authorization: `Bearer ${token}`, "if-match": '"initial"' },
    });
    expect(response.status).toBe(200);
    const revision = JSON.parse(response.headers.get("etag")!);
    const gateway = new UserDevices({
      prisma: handles.prisma,
      forwardSecret: userDeviceForwardSecret(encryptionKey),
    });
    const enrollment = () => gateway.desktopGrantRevision(userId, deviceId, "user_computer_shell");
    expect(await enrollment()).toBe(revision);
    await runAsSystem(
      "check the explicitly paired desktop after credential and session changes",
      async () => {
        const { prisma } = handles;
        const where = { id: deviceId };
        const device = await prisma.userDevice.findUniqueOrThrow({ where });
        await prisma.userDevice.update({ where, data: { tokenHash: randomUUID() } });
        expect(await enrollment()).toBe(DESKTOP_WRITE_UNGRANTED_REVISION);
        await prisma.userDevice.update({
          where,
          data: { tokenHash: device.tokenHash, sessionId: null },
        });
        expect(await enrollment()).toBe(DESKTOP_WRITE_UNGRANTED_REVISION);
        await prisma.userDevice.update({
          where,
          data: { sessionId: device.sessionId, revokedAt: new Date() },
        });
        expect(await enrollment()).toBe(DESKTOP_WRITE_UNGRANTED_REVISION);
        await prisma.userDevice.update({ where, data: { revokedAt: null } });
        expect(await enrollment()).toBe(revision);
        await prisma.session.update({
          where: { id: device.sessionId! },
          data: { expiresAt: new Date(0) },
        });
        expect(await enrollment()).toBe(DESKTOP_WRITE_UNGRANTED_REVISION);
      },
    );
  });

  it.skipIf(!process.env.DATABASE_MIGRATION_URL).each([
    ["observe", "active"],
    ["observe", "mixed device"],
    ["observe", "revoked"],
    ["act", "active"],
    ["act", "mixed device"],
    ["act", "revoked"],
    ["act", "revoked before chat"],
    ["act", "declined"],
    ["act", "legacy client"],
    ["act", "pending enrollment"],
    ["act", "enrolled routine"],
    ["act", "unenrolled routine"],
    ["shell", "active"],
    ["shell", "mixed device"],
    ["shell", "revoked"],
    ["shell", "revoked before chat"],
    ["shell", "declined"],
    ["shell", "legacy client"],
    ["shell", "enrolled routine"],
    ["shell", "unenrolled routine"],
  ] as const)(
    "routes %s from chat with %s authorization",
    async (action, grantStatus) => {
      const { handles, url, dataDir } = first!;
      await migrateJobQueue(process.env.DATABASE_MIGRATION_URL!);
      const { token, cookie, userId, deviceId } = await pairDesktop(url, "win32");
      const headers = {
        cookie,
        origin: url,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      const method = ({ act: "screenAct", observe: "screenObserve", shell: "execute" } as const)[
        action
      ];
      const kind = `user_computer_${action}` as const;
      const sharedKind = `desktop.${action}.v1` as const;
      const paths = desktopActionPaths[method];
      const grantUrl = new URL(paths.grant, url);
      const deliveryUrl = new URL(paths.delivery, url);
      const state = await fetch(grantUrl, { headers });
      expect(state.status).toBe(200);
      const enableGrant = () =>
        fetch(grantUrl, {
          method: "PUT",
          headers: { ...headers, "if-match": state.headers.get("etag")! },
        });
      if (grantStatus !== "unenrolled routine" && grantStatus !== "pending enrollment") {
        expect((await enableGrant()).status).toBe(200);
      }
      const calls: string[] = [];
      const observation = {
        app: "Notes",
        title: "Fixture window",
        tree: "Transient accessibility row",
      };
      const actions = [
        { kind: "menu", path: ["File", "New"] },
        { kind: "type", text: "Fixture" },
      ];
      const expectedRequest =
        action === "shell"
          ? { ...shellFixtureArgs, timeoutMs: sandboxCommandTimeoutMs() }
          : { app: "Notes", ...(action === "act" && { actions }) };
      const expectedResult =
        action === "shell"
          ? { stdout: "fixture-out", stderr: "fixture-err", code: 7 }
          : { app: "Notes", title: "Fixture window" };
      const expectedCall = action === "shell" ? "execute" : `${action} Notes`;
      const deliveries: number[] = [];
      const oldClientReceived = vi.fn();
      const unmarked = vi.fn();
      async function consume(request: object) {
        const response = await fetch(deliveryUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(request),
        });
        deliveries.push(response.status);
        return response.status === 204;
      }
      desktop = startUserDeviceClient({
        serverUrl: url,
        token,
        root: dataDir,
        onRevoked: vi.fn(),
        ...(grantStatus !== "legacy client"
          ? {
              serverHeaders: () => ({
                [DESKTOP_INVOCATIONS_HEADER]: "screen-observe,screen-act,execute",
              }),
            }
          : {}),
        async authorize(request) {
          if (
            action === "shell" &&
            (request.method === "provision" || request.method === "environment")
          )
            return true;
          if (grantStatus === "legacy client") {
            // A released client would run ordinary act frames, even if it discarded an unknown receipt.
            oldClientReceived();
            return true;
          }
          if (request.method !== method) return false;
          if (request.method === "execute") calls.push("execute");
          if (!request.invocationId) {
            unmarked();
            const state = await fetch(grantUrl, { headers });
            return state.ok && (await state.json()).configured === false;
          }
          if (request.method === "screenObserve") return consume(request);
          // The saved approval must match; an exact replay cannot spend it twice.
          if (request.method === "execute") {
            await consume({
              ...request,
              approvedShell: { ...request.approvedShell, command: "echo other-fixture" },
            });
          } else {
            await consume({ ...request, actions: [{ kind: "wait", ms: 1 }] });
          }
          const allowed = await consume(request);
          await consume(request);
          return allowed;
        },
        screen: {
          async observe(_scope, app) {
            calls.push(`observe ${app}`);
            return observation;
          },
          async act(_scope, app, received) {
            calls.push(`act ${app}`);
            expect(received).toEqual(actions);
            return { completed: received.length, observation };
          },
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
      const createBot = () =>
        rpc<{ id: string }>("bots/create", {
          name: "Screen fixture",
          title: "",
          description: "",
          instructions: "",
          notifyOnFinish: false,
        });
      const bot = await createBot();
      const prompt = {
        shell: shellFixturePrompt,
        act: 'type "Fixture" in a new Notes document on my computer',
        observe: "Look at Notes on my computer",
      }[action];
      if (grantStatus === "enrolled routine" || grantStatus === "unenrolled routine") {
        // Both installations have the same owner's routine approval and review mode. Only the device grant differs.
        await rpc("autoReview/set", { mode: "never" });
        const routine = await rpc<{ id: string }>("routines/create", {
          botId: bot.id,
          name: "Fixture routine",
          prompt,
          crons: ["0 9 * * *"],
          timezone: "UTC",
          active: false,
        });
        await rpc("routines/update", {
          routineId: routine.id,
          prompt,
          useComputer: true,
          active: true,
        });
        const dueAt = new Date(Date.now() - 1000);
        await runAsSystem("fire the screen fixture routine", async () => {
          await handles.prisma.routine.update({
            where: { id: routine.id },
            data: { nextRunAt: dueAt },
          });
          await handles.executor.wakeRoutine(routine.id, dueAt.toISOString());
        });
        const finished = await vi.waitFor(
          async () => {
            const run = await runAsSystem("read the finished screen fixture routine", () =>
              handles.prisma.run.findFirstOrThrow({
                where: { routineId: routine.id, trigger: "routine" },
                select: {
                  id: true,
                  status: true,
                  effects: {
                    where: { kind: { in: [kind, sharedKind] } },
                    select: { status: true, result: true },
                  },
                },
              }),
            );
            expect(run.status).toBe("completed");
            return run;
          },
          { timeout: 20_000 },
        );
        expect(finished.effects).toEqual(
          grantStatus === "enrolled routine"
            ? []
            : [{ status: "completed", result: expectedResult }],
        );
        expect(
          await runAsSystem("count routine device receipts", () =>
            handles.prisma.deviceInvocation.count({ where: { runId: finished.id } }),
          ),
        ).toBe(0);
        expect(deliveries).toEqual([]);
        expect(calls).toEqual(grantStatus === "enrolled routine" ? [] : [expectedCall]);
        expect(unmarked).toHaveBeenCalledTimes(grantStatus === "enrolled routine" ? 0 : 1);
        return;
      }
      if (grantStatus === "revoked before chat") {
        const revoked = await fetch(grantUrl, { method: "DELETE", headers });
        expect(await revoked.json()).toEqual({ allowed: false, configured: true });
        expect(await gateway.desktopGrantRevision(userId, deviceId, kind)).toBe(
          DESKTOP_WRITE_UNGRANTED_REVISION,
        );
      }
      const { runId } = await rpc<{ runId: string }>("threads/send", {
        botId: bot.id,
        text: prompt,
      });
      const effect = (
        id = runId,
        tool: string = grantStatus === "pending enrollment" ? kind : sharedKind,
      ) =>
        runAsSystem("read the screen test effect", () =>
          handles.prisma.externalEffect.findFirst({
            where: { runId: id, kind: tool },
            include: { deviceInvocation: true },
          }),
        );
      const card = (id = runId) =>
        runAsSystem("find the screen approval", () =>
          handles.prisma.message.findFirst({
            where: { runId: id, blocks: { path: ["0", "kind"], equals: "ask" } },
          }),
        );
      if (grantStatus === "revoked before chat") {
        await vi.waitFor(
          async () => {
            const run = await runAsSystem("read the refused desktop request", () =>
              handles.prisma.run.findUniqueOrThrow({
                where: { id: runId },
                select: { status: true },
              }),
            );
            expect(run.status).toBe("completed");
          },
          { timeout: 20_000 },
        );
        const decision = await runAsSystem("read the denied desktop call", () =>
          handles.prisma.auditEvent.findFirst({
            where: { runId, targetId: kind, action: "tool.call", outcome: "denied" },
            select: { metadata: true },
          }),
        );
        expect(decision?.metadata).toMatchObject({ reason: "user_computer_unsupported" });
        expect(await effect()).toBeNull();
        expect(await card()).toBeNull();
        expect(unmarked).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        expect(deliveries).toEqual([]);
        return;
      }
      await vi.waitFor(
        async () => {
          const request = (await effect())?.request;
          if (grantStatus === "pending enrollment") expect(request).toMatchObject(expectedRequest);
          else expect(request).toEqual({ ...expectedRequest, computerId: deviceId });
        },
        { timeout: 20_000 },
      );
      await vi.waitFor(
        async () => {
          const approval = await card();
          expect(approval).toBeTruthy();
          if (
            (grantStatus === "active" || grantStatus === "mixed device") &&
            action !== "observe"
          ) {
            const [ask] = MessageBlock.array().parse(approval!.blocks);
            if (ask?.kind !== "ask") throw new Error("Expected a Desktop approval card");
            expect(ask.actions).toEqual([
              { id: "allow", label: "Allow once" },
              { id: "deny", label: "Deny" },
            ]);
            const visible = [ask.text, ask.detail].join("\n");
            expect(visible).toContain("Desktop");
            expect(visible).not.toContain(deviceId);
            expect(ask.detail).toContain(
              action === "act"
                ? JSON.stringify(actions[0])
                : JSON.stringify(shellFixtureArgs.command),
            );
          }
        },
        { timeout: 10_000 },
      );
      expect(calls).toEqual([]);
      if (grantStatus === "pending enrollment") {
        expect((await enableGrant()).status).toBe(409);
        const revokeUrl = new URL(`${USER_DEVICE_PATH}/${deviceId}/grants/screen-act`, url);
        expect(
          (await fetch(revokeUrl, { method: "DELETE", headers: { cookie, origin: url } })).status,
        ).toBe(409);
      }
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
            calls.push("Unexpected second desktop request");
            return false;
          },
        });
        await vi.waitFor(async () =>
          expect(await gateway.connected(userId, other.deviceId)).toBeTruthy(),
        );
        const revoked = await fetch(grantUrl, { method: "DELETE", headers });
        expect(revoked.ok).toBe(true);
        if (action === "observe")
          expect(await gateway.desktopGrantRevision(userId, deviceId, kind)).toBe(
            JSON.parse(revoked.headers.get("etag")!),
          );
      }
      await rpc("threads/answer", {
        botId: bot.id,
        runId,
        messageId: (await card())!.id,
        answer: grantStatus === "declined" ? "deny" : "allow",
      });
      if (grantStatus === "pending enrollment") {
        await vi.waitFor(
          async () =>
            expect(await effect()).toMatchObject({
              status: "completed",
              result: expectedResult,
              deviceInvocation: null,
            }),
          { timeout: 20_000 },
        );
        expect(calls).toEqual([expectedCall]);
        expect(unmarked).toHaveBeenCalledOnce();
        expect(deliveries).toEqual([]);
        expect((await enableGrant()).status).toBe(200);
        return;
      }
      if (grantStatus === "legacy client") {
        await vi.waitFor(
          async () =>
            expect(await effect()).toMatchObject({
              status: "completed",
              result: { error: expect.any(String) },
            }),
          { timeout: 20_000 },
        );
        expect((await effect())?.deviceInvocation?.desktopReceivedAt).toBeFalsy();
        expect(oldClientReceived).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        return;
      }
      if (grantStatus === "declined") {
        await vi.waitFor(async () =>
          expect(await effect()).toMatchObject({ status: "denied", deviceInvocation: null }),
        );
        expect(calls).toEqual([]);
        expect(deliveries).toEqual([]);
        return;
      }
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
        expect(calls).toEqual([]);
        return;
      }
      await vi.waitFor(
        async () =>
          expect(await effect()).toMatchObject({
            status: "completed",
            result: expectedResult,
            deviceInvocation: {
              deviceId,
              action: kind,
              actionVersion: 1,
              desktopReceivedAt: expect.any(Date),
            },
          }),
        { timeout: 20_000 },
      );
      const sharedEffect = (await effect())!;
      expect(sharedEffect).toMatchObject({ kind: sharedKind, result: expectedResult });
      const approvalEvent = await runAsSystem("read the desktop approval audit", () =>
        handles.prisma.securityEvent.findFirstOrThrow({
          where: {
            type: "approval.decided",
            userId,
            metadata: { path: ["effectId"], equals: sharedEffect.id },
          },
          select: { metadata: true },
        }),
      );
      expect(approvalEvent.metadata).toMatchObject({ decision: "allow", effectKind: kind });
      expect(calls).toEqual([expectedCall]);
      expect(deliveries).toEqual(action === "observe" ? [204] : [403, 204, 403]);
      if (grantStatus !== "mixed device") return;

      const pair = await fetch(new URL(USER_DEVICE_PAIR_PATH, url), {
        method: "POST",
        headers: { cookie, origin: url, "content-type": "application/json" },
        body: JSON.stringify({ name: "Legacy desktop", platform: "win32" }),
      });
      expect(pair.status).toBe(201);
      const legacy = (await pair.json()) as UserDevicePairResponse;
      const frames: string[] = [];
      const legacyMethod = action === "shell" ? "execute" : "screenAct";
      const legacyKind = action === "shell" ? "user_computer_shell" : "user_computer_act";
      const legacyPrompt =
        action === "shell"
          ? shellFixturePrompt
          : 'type "Fixture" in a new Notes document on my computer';
      reconnected = startUserDeviceClient({
        serverUrl: url,
        token: legacy.token,
        root: dataDir,
        onRevoked: vi.fn(),
        async authorize(request) {
          frames.push(request.method);
          if (request.method === "environment" || request.method === "provision") return true;
          if (request.method !== legacyMethod || request.invocationId) return false;
          return (
            request.method === "screenAct" ||
            request.command.argv.at(-1) === shellFixtureArgs.command
          );
        },
        screen: {
          async act(_scope, _app, received) {
            expect(received).toEqual(actions);
            return { completed: received.length, observation };
          },
          observe: vi.fn(),
          close: vi.fn(),
        },
      });
      desktop.close();
      await vi.waitFor(async () =>
        expect((await gateway.connected(userId))?.deviceId).toBe(legacy.deviceId),
      );
      expect(await gateway.desktopGrantRevision(userId, legacy.deviceId, legacyKind)).toBeNull();
      const sendLegacy = async () => {
        const { id: botId } = await createBot();
        const { runId } = await rpc<{ runId: string }>("threads/send", {
          botId,
          text: legacyPrompt,
        });
        return { botId, runId };
      };

      // Previous Workers read these exact public kinds without a grant-revision predicate.
      const pairedSince = await gateway.pairedSince(userId);
      expect(pairedSince).toBeInstanceOf(Date);
      const standingScope = {
        spaceId: sharedEffect.spaceId,
        status: { in: ["approved", "executing", "completed", "uncertain"] },
        createdAt: { gte: pairedSince! },
        run: { userId },
      };
      const previousWorkerHasApproval = () =>
        runAsSystem("read the previous Worker's standing computer approval", async () => {
          if (action === "shell") {
            return Boolean(
              await handles.prisma.externalEffect.findFirst({
                where: { ...standingScope, kind: "user_computer_shell" },
                select: { id: true },
              }),
            );
          }
          const screen = await handles.prisma.externalEffect.findMany({
            where: {
              ...standingScope,
              kind: { in: ["user_computer_act", "user_computer_observe"] },
            },
            select: { id: true, request: true },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 200,
          });
          return screen.some(({ request }) => (request as { app: string }).app === "Notes");
        });
      expect(await previousWorkerHasApproval()).toBe(false);
      // A completed enrolled operation in this same Space does not approve the legacy computer.
      const firstLegacy = await sendLegacy();
      const pending = await vi.waitFor(
        async () => {
          const msg = await card(firstLegacy.runId);
          expect(msg?.blocks).toMatchObject([
            {
              kind: "ask",
              actions: [{ id: "allow", label: "Allow in this space" }, { id: "deny" }],
            },
          ]);
          return msg!;
        },
        { timeout: 20_000 },
      );
      expect(frames).toEqual([]);
      expect(await effect(firstLegacy.runId, legacyKind)).toMatchObject({
        status: "intended",
        desktopActionGrantRevision: null,
        desktopObserveGrantRevision: null,
        deviceInvocation: null,
      });
      await rpc("threads/answer", { ...firstLegacy, messageId: pending.id, answer: "allow" });
      const completed = (id: string) =>
        vi.waitFor(
          async () =>
            expect(await effect(id, legacyKind)).toMatchObject({
              status: "completed",
              result: expectedResult,
              deviceInvocation: null,
            }),
          { timeout: 20_000 },
        );
      await completed(firstLegacy.runId);
      expect(await previousWorkerHasApproval()).toBe(true);
      expect(frames.filter((method) => method === legacyMethod)).toHaveLength(1);
      // The legacy card's own space approval remains reusable by another chat.
      const nextLegacy = await sendLegacy();
      await completed(nextLegacy.runId);
      expect(await card(nextLegacy.runId)).toBeNull();
      expect(frames.filter((method) => method === legacyMethod)).toHaveLength(2);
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
    const next = await startForwardingApi("localhost");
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
    await vi.waitFor(async () =>
      expect((await connection())?.address).toBe(next.url.replace("127.0.0.1", "localhost")),
    );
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
