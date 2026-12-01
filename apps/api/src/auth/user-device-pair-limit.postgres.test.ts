import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  desktopObserveEnrollment,
  EmailEmulator,
  FakeSandboxProvider,
  getDesktopObserveGrant,
  USER_DEVICE_LIMIT,
} from "@rakazo/adapters";
import {
  DESKTOP_ACT_DELIVERY_PATH,
  DESKTOP_ACT_GRANT_PATH,
  DESKTOP_OBSERVE_DELIVERY_PATH,
  DESKTOP_OBSERVE_GRANT_PATH,
  DESKTOP_SHELL_DELIVERY_PATH,
  DESKTOP_SHELL_GRANT_PATH,
  USER_DEVICE_PAIR_PATH,
} from "@rakazo/contracts";
import { runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sessionCookieHeader } from "../../../../packages/testkit/src/index.js";
import type { AppHandles } from "../app.js";
import { createApp } from "../app.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const webOrigin = "http://127.0.0.1:5173";

describe.skipIf(!databaseUrl)("pairing holds the per-user device limit under races", () => {
  let handles: AppHandles;
  let dataDir: string;
  const email = new EmailEmulator();
  const stamp = Date.now();
  let account = 0;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-device-pair-limit-"));
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      sandboxProvider: "fake",
      sandbox: new FakeSandboxProvider(),
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      signupAllowlist: "",
      webOrigin,
      authUrl: webOrigin,
      email,
    });
  });

  afterAll(async () => {
    await handles?.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function auth(path: string, body: object, cookie = "") {
    const response = await handles.app.request(`/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: webOrigin,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
    expect(response.status, `${path}: ${await response.clone().text()}`).toBe(200);
    return response;
  }

  async function newAccount() {
    const address = `device-pair-limit-${stamp}-${++account}@example.test`;
    const password = "test-password-123";
    await auth("/sign-up/email", { email: address, password, name: "Owner" });
    const signIn = async () =>
      sessionCookieHeader(await auth("/sign-in/email", { email: address, password }));
    return { signIn };
  }

  const pairRequest = (cookie: string, name: string, pairingKey?: string) =>
    handles.app.request(USER_DEVICE_PAIR_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name, platform: "darwin", pairingKey }),
    });

  async function pair(cookie: string) {
    const response = await pairRequest(cookie, "Desktop");
    expect(response.status).toBe(201);
    return (await response.json()) as { userId: string };
  }

  it("binds native observation consent to the paired device and keeps withdrawal effective across stale confirmations", async () => {
    const owner = await newAccount();
    const cookie = await owner.signIn();
    const otherSession = await owner.signIn();
    const response = await pairRequest(cookie, "Desktop");
    expect(response.status).toBe(201);
    const { token, deviceId, userId } = await response.json();
    const target = { deviceId, userId };
    const manage = (method: string, cookieHeader: string, etag?: string) =>
      handles.app.request(DESKTOP_OBSERVE_GRANT_PATH, {
        method,
        headers: {
          cookie: cookieHeader,
          authorization: `Bearer ${token}`,
          ...(etag ? { "if-match": etag } : {}),
        },
      });
    const eligible = () =>
      runAsSystem("verify paired observation grant", () =>
        handles.prisma.$transaction((tx) => getDesktopObserveGrant(tx, target)),
      );
    expect(await desktopObserveEnrollment(handles.prisma, target)).toBeNull();
    expect(await eligible()).toBeNull();
    expect((await manage("GET", otherSession)).status).toBe(403);
    expect(
      (await handles.app.request(DESKTOP_OBSERVE_GRANT_PATH, { headers: { cookie } })).status,
    ).toBe(401);
    const original = await manage("GET", cookie);
    expect(original.status).toBe(200);
    expect(await original.json()).toEqual({ allowed: false, configured: false });
    const tag = original.headers.get("etag")!;
    expect((await manage("PUT", cookie)).status).toBe(412);
    expect((await manage("PUT", cookie, tag)).status).toBe(200);
    const firstEpoch = await eligible();
    expect(firstEpoch).toEqual(expect.any(String));
    const secondDevice = await (await pairRequest(cookie, "Another computer")).json();
    expect(
      await desktopObserveEnrollment(handles.prisma, { userId, deviceId: secondDevice.deviceId }),
    ).toBeNull();
    const unknownDelivery = await handles.app.request(DESKTOP_OBSERVE_DELIVERY_PATH, {
      method: "POST",
      headers: { cookie, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        method: "screenObserve",
        botId: "fixture-bot",
        runId: "fixture-run",
        app: "Editor",
        invocationId: "aea49310-ad20-4c7d-84e8-919ee9758ac4",
      }),
    });
    expect(unknownDelivery.status).toBe(403);
    const remote = (ownerCookie: string) =>
      handles.app.request(`/api/devices/${deviceId}/grants/screen-observe`, {
        method: "DELETE",
        headers: { cookie: ownerCookie },
      });
    expect((await remote(await (await newAccount()).signIn())).status).toBe(404);
    expect(await eligible()).toBe(firstEpoch);
    expect((await remote(otherSession)).status).toBe(204);
    expect(await eligible()).toBeNull();
    expect(await (await manage("GET", cookie)).json()).toEqual({
      allowed: false,
      configured: true,
    });
    expect(await desktopObserveEnrollment(handles.prisma, target)).toEqual(expect.any(String));
    expect((await manage("PUT", cookie, tag)).status).toBe(412);
    const nextTag = (await manage("GET", cookie)).headers.get("etag")!;
    expect((await manage("PUT", cookie, nextTag)).status).toBe(200);
    expect(await eligible()).not.toBe(firstEpoch);
  });

  it("requires this paired sign-in for app control independently of observation", async () => {
    const owner = await newAccount();
    const cookie = await owner.signIn();
    const otherCookie = await owner.signIn();
    const { token, deviceId } = await (await pairRequest(cookie, "Desktop")).json();
    const headers = {
      cookie,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    async function allow(path: string) {
      const read = await handles.app.request(path, { headers });
      expect(await read.json()).toEqual({ allowed: false, configured: false });
      const write = await handles.app.request(path, {
        method: "PUT",
        headers: { ...headers, "if-match": read.headers.get("etag")! },
      });
      expect(write.status).toBe(200);
    }
    await allow(DESKTOP_OBSERVE_GRANT_PATH);
    expect(
      (
        await handles.app.request(DESKTOP_ACT_GRANT_PATH, {
          headers: { ...headers, cookie: otherCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (await handles.app.request(DESKTOP_ACT_GRANT_PATH, { headers: { cookie } })).status,
    ).toBe(401);
    await allow(DESKTOP_ACT_GRANT_PATH);
    const unknown = {
      method: "screenAct",
      botId: "fixture-bot",
      runId: "fixture-run",
      app: "Editor",
      invocationId: "aea49310-ad20-4c7d-84e8-919ee9758ac4",
      actions: [{ kind: "type", text: "x".repeat(10_000) }],
    };
    expect(
      (
        await handles.app.request(DESKTOP_ACT_DELIVERY_PATH, {
          method: "POST",
          headers,
          body: JSON.stringify(unknown),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await handles.app.request(DESKTOP_OBSERVE_DELIVERY_PATH, {
          method: "POST",
          headers,
          body: JSON.stringify({ ...unknown, actions: [] }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await handles.app.request(`/api/devices/${deviceId}/grants/screen-act`, {
          method: "DELETE",
          headers: { cookie: otherCookie },
        })
      ).status,
    ).toBe(204);
    for (const [path, allowed] of [
      [DESKTOP_ACT_GRANT_PATH, false],
      [DESKTOP_OBSERVE_GRANT_PATH, true],
    ] as const)
      expect(await (await handles.app.request(path, { headers })).json()).toEqual({
        allowed,
        configured: true,
      });
  });

  it("supports shell consent on a paired Linux desktop without granting app control", async () => {
    const owner = await newAccount();
    const cookie = await owner.signIn();
    const pair = await handles.app.request(USER_DEVICE_PAIR_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "Desktop", platform: "linux" }),
    });
    expect(pair.status).toBe(201);
    const { token, deviceId } = await pair.json();
    const headers = { cookie, authorization: `Bearer ${token}` };
    const read = await handles.app.request(DESKTOP_SHELL_GRANT_PATH, { headers });
    expect(await read.json()).toEqual({ allowed: false, configured: false });
    const write = await handles.app.request(DESKTOP_SHELL_GRANT_PATH, {
      method: "PUT",
      headers: { ...headers, "if-match": read.headers.get("etag")! },
    });
    expect(write.status).toBe(200);
    expect((await handles.app.request(DESKTOP_ACT_GRANT_PATH, { headers })).status).toBe(403);
    const incomplete = await handles.app.request(DESKTOP_SHELL_DELIVERY_PATH, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        method: "execute",
        botId: "fixture-bot",
        runId: "fixture-run",
        command: { argv: ["fixture"] },
        invocationId: "8db3ded0-d5a5-44da-a523-ff86ad489263",
      }),
    });
    expect(incomplete.status).toBe(400);
    const revoke = await handles.app.request(`/api/devices/${deviceId}/grants/shell`, {
      method: "DELETE",
      headers: { cookie },
    });
    expect(revoke.status).toBe(204);
    expect(await (await handles.app.request(DESKTOP_SHELL_GRANT_PATH, { headers })).json()).toEqual(
      { allowed: false, configured: true },
    );
  });

  it("recovers concurrent retries of the same pairing at the device limit", async () => {
    const owner = await newAccount();
    const cookie = await owner.signIn();
    for (let index = 0; index < USER_DEVICE_LIMIT - 1; index += 1) await pair(cookie);
    const token = "c".repeat(64);
    const responses = await Promise.all([
      pairRequest(cookie, "Desktop", token),
      pairRequest(cookie, "Desktop", token),
    ]);
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const [first, second] = await Promise.all(responses.map((response) => response.json()));
    expect(second).toEqual(first);
    expect((await pairRequest(cookie, "Desktop", token)).status).toBe(201);
    expect((await pairRequest(cookie, "Another desktop")).status).toBe(409);
  });

  it("isolates the same retry key raced by different accounts", async () => {
    const first = await newAccount();
    const second = await newAccount();
    const cookies = await Promise.all([first.signIn(), second.signIn()]);
    const responses = await Promise.all(
      cookies.map((cookie) => pairRequest(cookie, "Desktop", "d".repeat(64))),
    );
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const [a, b] = await Promise.all(responses.map((response) => response.json()));
    expect(a.token).not.toBe(b.token);
  });

  it("keeps exactly the limit when two pairings race at it", async () => {
    const owner = await newAccount();
    const cookie = await owner.signIn();
    let userId = "";
    for (let index = 0; index < USER_DEVICE_LIMIT - 1; index += 1)
      userId = (await pair(cookie)).userId;

    // Hold the account row, so both pairings count before either insert commits:
    // the insert needs a key share of that row and waits for the update lock.
    const racing: Array<Promise<Response>> = [];
    await runAsSystem("hold the account row while pairings race", () =>
      handles.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "user" WHERE id = ${userId} FOR UPDATE`;
          const [held] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          racing.push(
            Promise.resolve(pairRequest(cookie, "Racer A")),
            Promise.resolve(pairRequest(cookie, "Racer B")),
          );
          // Count only sessions queued behind this holder, directly or behind a queued
          // pairing, in this database; poll outside the transaction so every check reads
          // fresh activity instead of the transaction's cached snapshot.
          await vi.waitFor(async () => {
            const [row] = await runAsSystem(
              "count pairings queued behind the held row",
              () =>
                handles.prisma.$queryRaw<Array<{ waiters: number }>>`
                WITH RECURSIVE queued(pid) AS (
                  SELECT pid FROM pg_stat_activity
                  WHERE datname = current_database() AND ${held!.pid}::int = ANY(pg_blocking_pids(pid))
                  UNION
                  SELECT a.pid FROM pg_stat_activity a JOIN queued q ON q.pid = ANY(pg_blocking_pids(a.pid))
                  WHERE a.datname = current_database()
                )
                SELECT count(*)::int AS waiters FROM queued`,
            );
            expect(row?.waiters).toBeGreaterThanOrEqual(2);
          });
        },
        { timeout: 20_000 },
      ),
    );

    const statuses = (await Promise.all(racing)).map((response) => response.status).sort();
    expect(statuses).toEqual([201, 409]);
    const active = await runAsSystem("count the account's paired computers", () =>
      handles.prisma.userDevice.count({ where: { userId, revokedAt: null } }),
    );
    expect(active).toBe(USER_DEVICE_LIMIT);
  });
});
