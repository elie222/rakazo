import { EventEmitter } from "node:events";
import type { UserDeviceSocket } from "@rakazo/adapters";
import {
  USER_DEVICE_DISCONNECT_PATH,
  USER_DEVICE_FORWARD_PATH,
  UserDeviceHub,
  UserDevices,
  userDeviceForwardSecret,
} from "@rakazo/adapters";
import { BROWSER_EGRESS_BOTS_PATH, PAIRING_KEY_TAKEN } from "@rakazo/contracts";
import { hashToken } from "@rakazo/core/node/opaque-token";
import type { PrismaClient } from "@rakazo/db";
import { installSecurityEventStore } from "@rakazo/db";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endUserDeviceSession, mountUserDeviceRoutes } from "./user-devices.js";

interface Row {
  id: string;
  userId: string;
  name: string;
  platform: string;
  tokenHash: string;
  kind?: string;
  sessionId: string | null;
  createdAt: Date;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
}

function fakePrisma() {
  const rows: Row[] = [];
  const connections = new Map<string, Date>();
  const events: Array<{ type: string; userId: string | null; metadata: object }> = [];
  /** Live sessions by id, with their expiry. Every test user starts signed in. */
  const sessions = new Map<string, Date>();
  /** Users with no sign-in left at all. */
  const signedOutUsers = new Set<string>();
  const signedIn = (id: string) =>
    sessions.get(id) ?? (id.endsWith("-ended") ? null : new Date(Date.now() + 60_000));
  type Where = Partial<Row> & { OR?: Partial<Row>[] };
  const matches = (row: Row, { OR, ...where }: Where): boolean =>
    Object.entries(where).every(
      ([key, value]) =>
        (key === "kind" ? (row.kind ?? "computer") : row[key as keyof Row]) === value,
    ) &&
    (!OR || OR.some((option) => matches(row, option)));
  const prisma = {
    userDevice: {
      count: async ({ where }: { where: Partial<Row> }) =>
        rows.filter((row) => matches(row, where)).length,
      create: async ({
        data,
      }: {
        data: Omit<Row, "id" | "createdAt" | "lastSeenAt" | "revokedAt" | "sessionId"> &
          Partial<Pick<Row, "lastSeenAt" | "revokedAt" | "sessionId">>;
      }) => {
        const row = {
          id: `device-${rows.length + 1}`,
          createdAt: new Date(),
          lastSeenAt: null,
          revokedAt: null,
          sessionId: null,
          ...data,
        };
        rows.push(row);
        return { id: row.id };
      },
      findMany: async ({
        where,
        select,
      }: {
        where: Where;
        select?: { connections?: { where: { heartbeatAt: { gt: Date } } } };
      }) =>
        rows
          .filter((row) => matches(row, where))
          .map((row) => {
            const after = select?.connections?.where.heartbeatAt.gt;
            const heartbeatAt = connections.get(row.id);
            return {
              ...row,
              connections:
                after && heartbeatAt && heartbeatAt > after ? [{ deviceId: row.id }] : [],
            };
          }),
      findUnique: async ({ where }: { where: { tokenHash: string; kind?: string } }) =>
        rows.find((row) => matches(row, where)) ?? null,
      update: async () => ({}),
      updateMany: async ({ where, data }: { where: Partial<Row>; data: Partial<Row> }) => {
        const hit = rows.filter((row) => matches(row, where));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      },
    },
    userDeviceConnection: {
      upsert: async ({ create }: { create: { deviceId: string; heartbeatAt: Date } }) =>
        connections.set(create.deviceId, create.heartbeatAt),
      deleteMany: async () => ({ count: 0 }),
      findFirst: async () => null,
      findUnique: async () => null,
    },
    session: {
      findFirst: async ({ where }: { where: { id?: string; userId?: string } }) => {
        if (where.id) {
          const expiry = signedIn(where.id);
          return expiry && expiry > new Date() ? { id: where.id } : null;
        }
        return signedOutUsers.has(where.userId!) ? null : { id: `${where.userId}-session` };
      },
      findMany: async ({
        where,
      }: {
        where: { id?: { in: string[] }; userId?: { in: string[] }; expiresAt: { gt: Date } };
      }) =>
        where.userId
          ? where.userId.in
              .filter((userId) => !signedOutUsers.has(userId))
              .map((userId) => ({ userId }))
          : where
              .id!.in.filter((id) => {
                const expiresAt = signedIn(id);
                return expiresAt !== null && expiresAt > where.expiresAt.gt;
              })
              .map((id) => ({ id })),
    },
    securityEvent: {
      create: async ({ data }: { data: (typeof events)[number] }) => events.push(data),
    },
    $executeRaw: async () => 1,
    $queryRaw: async (query: TemplateStringsArray, ...params: string[]): Promise<unknown[]> => {
      if (query.join("").includes("FROM bots")) {
        const [id, userId] = params;
        const bot = await (prisma as unknown as PrismaClient).bot.findFirst({
          where: { id, userId },
          select: { spaceId: true, browserEgress: true },
        });
        return bot ? [bot] : [];
      }
      if (!query.join("").includes("FROM user_devices")) return [];
      const [id, userId, kind] = params;
      return rows.filter((row) => matches(row, { id, userId, kind, revokedAt: null }));
    },
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  };
  return {
    prisma: prisma as unknown as PrismaClient,
    rows,
    events,
    connections,
    sessions,
    signedOutUsers,
  };
}

class FakeSocket extends EventEmitter implements UserDeviceSocket {
  sent: unknown[] = [];
  closedWith?: number;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.closedWith = code;
    this.emit("close");
  }
  ping() {}
  terminate() {
    this.close();
  }
}

const secret = userDeviceForwardSecret("test-key");
const hubs: UserDeviceHub[] = [];

function setup(browserEgressEnabled = true) {
  const db = fakePrisma();
  installSecurityEventStore(db.prisma);
  const hub = new UserDeviceHub({ prisma: db.prisma, address: "http://127.0.0.1:3100" });
  hubs.push(hub);
  const app = new Hono();
  const devices = new UserDevices({ prisma: db.prisma, forwardSecret: secret, hub });
  mountUserDeviceRoutes(app, {
    prisma: db.prisma,
    hub,
    devices,
    forwardSecret: secret,
    browserEgressEnabled,
    pairingSecret: "test-pairing-secret",
    session: async (request) => {
      const userId = request.headers.get("x-test-user");
      return userId
        ? { userId, sessionId: request.headers.get("x-test-session") ?? `${userId}-session` }
        : null;
    },
    trustedOrigin: (origin) => origin === "http://app.test",
  });
  const pair = (
    user: string | null,
    init: { origin?: string; body?: unknown; session?: string } = {},
  ) =>
    app.request("/api/devices/pair", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(user ? { "x-test-user": user } : {}),
        ...(init.session ? { "x-test-session": init.session } : {}),
        ...(init.origin ? { origin: init.origin } : {}),
      },
      body: JSON.stringify(init.body ?? { name: "Laptop", platform: "darwin" }),
    });
  const attach = async (deviceId: string, userId = "user-1") => {
    const socket = new FakeSocket();
    await hub.attach({ id: deviceId, userId, name: "Laptop", platform: "darwin" }, socket);
    return socket;
  };
  return { ...db, hub, app, pair, attach, store: { prisma: db.prisma, devices } };
}

afterEach(async () => {
  installSecurityEventStore(undefined);
  await Promise.all(hubs.splice(0).map((hub) => hub.close()));
});

it("requires fresh desktop confirmation to activate browser routing after revocation", async () => {
  const { app, pair, prisma, store } = setup();
  const { token, deviceId } = await (await pair("user-1")).json();
  const bot: { name: string; spaceId: string; browserEgress: object | null } = {
    name: "Test bot",
    spaceId: "space-example",
    browserEgress: null,
  };
  const updateMany = vi.fn(async ({ data }: { data: { browserEgress: object } }) => {
    bot.browserEgress = data.browserEgress;
    return { count: 1 };
  });
  Object.assign(prisma, { bot: { findFirst: async () => bot, updateMany } });
  const path = `${BROWSER_EGRESS_BOTS_PATH}/bot-example`;
  const bearer = { authorization: `Bearer ${token}` };
  const headers = { ...bearer, "x-test-user": "user-1" };
  expect((await app.request(path, { headers: bearer })).status).toBe(401);
  const approval = await app.request(path, { headers });
  expect(await approval.json()).toEqual({ name: "Test bot", revision: null, setting: null });
  const hosts = ["www.example.com"];
  const nonce = "4e951aa7-1a45-4389-acf7-979ff67be227";
  let confirmed = false;
  const proof = vi.spyOn(store.devices, "request").mockImplementation(async function* <T>(
    ...[, request]: Parameters<UserDevices["request"]>
  ) {
    if (request.method !== "browserEgressStatus") throw new Error("Expected a consent check");
    yield (
      confirmed && request.consent.expectedRevision === null && request.consent.nonce === nonce
        ? hosts
        : []
    ) as T;
  });
  const activate = (credential: Record<string, string>, expectedRevision: string | null = null) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...credential },
      body: JSON.stringify({ hosts, expectedRevision, nonce }),
    });
  expect((await activate({ "x-test-user": "user-1" })).status).toBe(401);
  expect((await activate(bearer)).status).toBe(401);
  expect((await activate({ ...bearer, "x-test-user": "user-2" })).status).toBe(403);
  expect((await activate(headers)).status).toBe(403);
  expect(updateMany).not.toHaveBeenCalled();
  confirmed = true;
  expect((await activate(headers)).status).toBe(204);
  expect(bot.browserEgress).toMatchObject({ deviceId, hosts });
  expect(await (await app.request(path, { headers })).json()).toMatchObject({
    setting: { deviceId, hosts },
  });
  const saved = bot.browserEgress;
  expect((await activate(headers)).status).toBe(204);
  expect(bot.browserEgress).toEqual(saved);
  const cleared = { revision: "24686078-c41e-4994-bdaa-5dd3721869bd" };
  bot.browserEgress = cleared;
  expect((await activate(headers)).status).toBe(409);
  expect((await activate(headers, cleared.revision)).status).toBe(403);
  expect(bot.browserEgress).toEqual(cleared);
  expect(updateMany).toHaveBeenCalledOnce();
  expect(proof).toHaveBeenCalledTimes(3);
});

it("authenticates desktop activation before checking whether routing is enabled", async () => {
  const { app, pair } = setup(false);
  const { token } = await (await pair("user-1")).json();
  const path = `${BROWSER_EGRESS_BOTS_PATH}/bot-example`;
  expect((await app.request(path, { method: "POST" })).status).toBe(401);
  const response = await app.request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "x-test-user": "user-1" },
  });
  expect(response.status).toBe(400);
});

it("preserves the working route if the replacement computer is revoked during approval", async () => {
  const { app, pair, prisma, rows, store } = setup();
  const original = await (await pair("user-1")).json();
  const replacement = await (await pair("user-1")).json();
  const hosts = ["www.example.com"];
  const working = {
    deviceId: original.deviceId,
    hosts,
    revision: "24686078-c41e-4994-bdaa-5dd3721869bd",
    consent: { expectedRevision: null, nonce: "4e951aa7-1a45-4389-acf7-979ff67be227" },
  };
  const updateMany = vi.fn(async () => ({ count: 1 }));
  Object.assign(prisma, {
    bot: {
      findFirst: async () => ({ browserEgress: working, spaceId: "space-example" }),
      updateMany,
    },
  });
  vi.spyOn(store.devices, "request").mockImplementation(async function* <T>() {
    rows.find(({ id }) => id === replacement.deviceId)!.revokedAt = new Date();
    yield hosts as T;
  });

  const response = await app.request(`${BROWSER_EGRESS_BOTS_PATH}/bot-example`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${replacement.token}`,
      "x-test-user": "user-1",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      hosts,
      expectedRevision: working.revision,
      nonce: working.consent.nonce,
    }),
  });
  expect(response.status).toBe(403);
  expect(updateMany).not.toHaveBeenCalled();
});

it.each(["before", "after"])(
  "withdraws an approval %s its write without clearing newer approvals",
  async (when) => {
    const { app, pair, prisma, store } = setup();
    const { token, deviceId } = await (await pair("user-1")).json();
    const bot = { spaceId: "space-example", browserEgress: null as object | null };
    const updateMany = vi.fn(async ({ data }: { data: { browserEgress: object } }) => {
      bot.browserEgress = data.browserEgress;
      return { count: 1 };
    });
    Object.assign(prisma, { bot: { findFirst: async () => bot, updateMany } });
    const hosts = ["www.example.com"];
    const proof = { expectedRevision: null, nonce: "4e951aa7-1a45-4389-acf7-979ff67be227" };
    const request = (method: "POST" | "DELETE", body: object) =>
      app.request(`${BROWSER_EGRESS_BOTS_PATH}/bot-example`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "x-test-user": "user-1",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    vi.spyOn(store.devices, "request").mockImplementation(async function* <T>() {
      if (when === "before") expect((await request("DELETE", proof)).status).toBe(204);
      yield hosts as T;
    });

    expect((await request("POST", { ...proof, hosts })).status).toBe(when === "before" ? 409 : 204);
    if (when === "after") expect((await request("DELETE", proof)).status).toBe(204);
    expect(bot.browserEgress).toEqual({ revision: expect.any(String) });
    expect((await request("POST", { ...proof, hosts })).status).toBe(409);

    const newer = {
      deviceId,
      hosts,
      revision: "24686078-c41e-4994-bdaa-5dd3721869bd",
      consent: { expectedRevision: null, nonce: "34686078-c41e-4994-bdaa-5dd3721869bd" },
    };
    bot.browserEgress = newer;
    expect((await request("DELETE", proof)).status).toBe(204);
    expect(bot.browserEgress).toEqual(newer);

    const replacement = await (await pair("user-1")).json();
    const pending = { expectedRevision: newer.revision, nonce: proof.nonce };
    const replacementRequest = (method: "POST" | "DELETE", body: object) =>
      app.request(`${BROWSER_EGRESS_BOTS_PATH}/bot-example`, {
        method,
        headers: {
          authorization: `Bearer ${replacement.token}`,
          "x-test-user": "user-1",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    expect((await replacementRequest("DELETE", pending)).status).toBe(204);
    expect(bot.browserEgress).toEqual({ ...newer, activationRevision: expect.any(String) });
    expect((await replacementRequest("POST", { ...pending, hosts })).status).toBe(409);
  },
);

describe("device pairing", () => {
  it("keeps the computer pairing limit apart from phones, which the owner can remove", async () => {
    const { app, pair, rows } = setup();
    expect((await pair("user-1")).status).toBe(201);
    rows[0]!.kind = "mobile";
    for (let index = 0; index < 10; index += 1) expect((await pair("user-1")).status).toBe(201);
    expect((await pair("user-1")).status).toBe(409);
    const remove = await app.request(`/api/devices/${rows[0]!.id}`, {
      method: "DELETE",
      headers: { "x-test-user": "user-1" },
    });
    expect(remove.status).toBe(204);
    expect(rows[0]!.revokedAt).not.toBeNull();
  });
  it("recovers a lost response without adding devices or repeating security events", async () => {
    const { pair, rows, events } = setup();
    const body = { name: "Laptop", platform: "darwin", pairingKey: "a".repeat(64) };
    const first = await pair("user-1", { body });
    const result = await first.json();
    for (let index = 1; index < 10; index += 1) await pair("user-1");
    const retried = await pair("user-1", { body });
    expect(retried.status).toBe(201);
    expect(await retried.json()).toEqual(result);
    expect(rows).toHaveLength(10);
    expect(events.filter((event) => event.type === "device.paired")).toHaveLength(10);
    expect(result.token).toMatch(/^[a-f0-9]{64}$/);
    expect(result.token).not.toBe(body.pairingKey);
    expect(rows[0]?.tokenHash).toBe(hashToken(result.token));
  });

  it("scopes retry keys to the account and session without reviving revoked pairings", async () => {
    const { pair, rows } = setup();
    const body = { name: "Laptop", platform: "darwin", pairingKey: "b".repeat(64) };
    expect((await pair("user-1", { body, session: "desktop" })).status).toBe(201);
    expect((await pair("user-2", { body, session: "desktop" })).status).toBe(201);
    expect((await pair("user-1", { body, session: "other" })).status).toBe(401);
    expect(
      (await pair("user-1", { body: { ...body, pairingKey: "c".repeat(64) }, session: "other" }))
        .status,
    ).toBe(201);
    rows[0]!.revokedAt = new Date();
    expect((await pair("user-1", { body, session: "desktop" })).status).toBe(409);
    expect(new Set(rows.map((row) => row.tokenHash)).size).toBe(3);
  });

  it("answers a phone's taken retry key with a code, not a rejected sign-in", async () => {
    const { pair } = setup();
    const body = { name: "Pixel", platform: "android", pairingKey: "d".repeat(64) };
    expect((await pair("user-1", { body, session: "phone" })).status).toBe(201);
    const taken = await pair("user-1", { body, session: "other" });
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({ code: PAIRING_KEY_TAKEN });
  });

  it.each([1, 10])(
    "recovers a lost response after session replacement with %i active devices",
    async (count) => {
      const { pair, rows, store } = setup();
      const body = { name: "Laptop", platform: "darwin", pairingKey: "e".repeat(64) };
      const first = await (await pair("user-1", { body, session: "original" })).json();
      for (let index = 1; index < count; index += 1) await pair("user-1");
      await endUserDeviceSession(
        store,
        { id: "original", userId: "user-1" },
        { id: "replacement" },
      );
      const recovered = await pair("user-1", { body, session: "replacement" });
      expect(recovered.status).toBe(201);
      expect(await recovered.json()).toEqual(first);
      expect(rows).toHaveLength(count);
      expect((await pair("user-1", { body, session: "unrelated" })).status).toBe(401);
    },
  );

  it("rejects malformed retry credentials", async () => {
    const { pair, rows } = setup();
    for (const token of ["", "short", "g".repeat(64), "a".repeat(65)]) {
      expect(
        (await pair("user-1", { body: { name: "Laptop", platform: "darwin", pairingKey: token } }))
          .status,
      ).toBe(400);
    }
    expect(rows).toEqual([]);
  });

  it("requires a session and a JSON body, and refuses a foreign origin", async () => {
    const { pair, app } = setup();
    expect((await pair(null)).status).toBe(401);
    expect((await pair("user-1", { origin: "https://evil.test" })).status).toBe(403);
    expect((await pair("user-1", { body: { name: "", platform: "darwin" } })).status).toBe(400);
    const form = await app.request("/api/devices/pair", {
      method: "POST",
      headers: { "content-type": "text/plain", "x-test-user": "user-1" },
      body: JSON.stringify({ name: "Laptop", platform: "darwin" }),
    });
    expect(form.status).toBe(415);
  });

  it("returns the token once and stores only its hash", async () => {
    const { pair, rows, events } = setup();
    const response = await pair("user-1", { origin: "http://app.test" });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { deviceId, token, userId } = await response.json();
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(userId).toBe("user-1");
    expect(rows).toEqual([
      expect.objectContaining({ id: deviceId, userId: "user-1", sessionId: "user-1-session" }),
    ]);
    expect(rows[0]!.tokenHash).toBe(hashToken(token));
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(events).toEqual([
      expect.objectContaining({
        type: "device.paired",
        userId: "user-1",
        metadata: { deviceId, platform: "darwin" },
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain(token);
  });

  it("caps active devices per user", async () => {
    const { pair } = setup();
    for (let index = 0; index < 10; index += 1) expect((await pair("user-1")).status).toBe(201);
    expect((await pair("user-1")).status).toBe(409);
    expect((await pair("user-2")).status).toBe(201);
  });

  it("lists the user's own active devices", async () => {
    const { pair, app } = setup();
    await pair("user-1");
    await pair("user-2");
    const response = await app.request("/api/devices", { headers: { "x-test-user": "user-1" } });
    const { devices } = await response.json();
    expect(devices).toEqual([
      expect.objectContaining({ deviceId: "device-1", name: "Laptop", connected: false }),
    ]);
    expect(JSON.stringify(devices)).not.toContain("tokenHash");
  });

  it("shows each device's own live connection", async () => {
    const { pair, app, hub, connections } = setup();
    await pair("user-1");
    await pair("user-1");
    await pair("user-1");
    for (const id of ["device-1", "device-2"])
      await hub.attach(
        { id, userId: "user-1", name: "Laptop", platform: "darwin" },
        new FakeSocket(),
      );
    connections.set("device-2", new Date(Date.now() - 10 * 60_000));
    const response = await app.request("/api/devices", { headers: { "x-test-user": "user-1" } });
    const { devices } = await response.json();
    expect(
      Object.fromEntries(
        devices.map((device: { deviceId: string; connected: boolean }) => [
          device.deviceId,
          device.connected,
        ]),
      ),
    ).toEqual({ "device-1": true, "device-2": false, "device-3": false });
  });
});

describe("device revoke", () => {
  it("lets only the owner revoke, then closes the socket and records it", async () => {
    const { pair, app, hub, rows, events } = setup();
    const { deviceId } = await (await pair("user-1")).json();
    const socket = new FakeSocket();
    await hub.attach(
      { id: deviceId, userId: "user-1", name: "Laptop", platform: "darwin" },
      socket,
    );
    const remove = (user: string) =>
      app.request(`/api/devices/${deviceId}`, {
        method: "DELETE",
        headers: { "x-test-user": user },
      });
    expect((await remove("user-2")).status).toBe(404);
    expect(rows[0]!.revokedAt).toBeNull();
    expect((await remove("user-1")).status).toBe(204);
    expect(rows[0]!.revokedAt).toBeInstanceOf(Date);
    expect(socket.sent).toContainEqual({ type: "revoked" });
    expect(socket.closedWith).toBe(4001);
    expect(events.at(-1)).toMatchObject({ type: "device.revoked", metadata: { deviceId } });
    expect((await remove("user-1")).status).toBe(404);
  });

  it("lets a device revoke itself with its token, which then stops working", async () => {
    const { pair, app, hub } = setup();
    const { token } = await (await pair("user-1")).json();
    const self = () =>
      app.request("/api/devices/self", {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await self()).status).toBe(204);
    await expect(hub.authenticate(`Bearer ${token}`)).resolves.toBeNull();
    expect((await self()).status).toBe(401);
  });
});

describe("device sessions", () => {
  it("revokes a device when the session that paired it ends, and says why", async () => {
    const { pair, attach, store, hub, rows, events } = setup();
    const { deviceId, token } = await (await pair("user-1", { session: "desktop" })).json();
    const other = await (await pair("user-1", { session: "laptop" })).json();
    const socket = await attach(deviceId);

    await endUserDeviceSession(store, { id: "phone", userId: "user-1" });
    expect(rows.every((row) => row.revokedAt === null)).toBe(true);

    await endUserDeviceSession(store, { id: "desktop", userId: "user-2" });
    expect(rows.every((row) => row.revokedAt === null)).toBe(true);

    await endUserDeviceSession(store, { id: "desktop", userId: "user-1" });
    expect(rows.find((row) => row.id === deviceId)?.revokedAt).toBeInstanceOf(Date);
    expect(rows.find((row) => row.id === other.deviceId)?.revokedAt).toBeNull();
    await expect(hub.authenticate(`Bearer ${token}`)).resolves.toBeNull();
    expect(socket.sent).toContainEqual({ type: "revoked", reason: "session-ended" });
    expect(socket.closedWith).toBe(4001);
    expect(events.at(-1)).toMatchObject({
      type: "device.revoked",
      userId: "user-1",
      metadata: { deviceId, by: "session" },
    });
  });

  it("keeps a device on the session that replaces its own", async () => {
    const { pair, store, hub, rows } = setup();
    const { token } = await (await pair("user-1", { session: "desktop" })).json();

    await endUserDeviceSession(store, { id: "desktop", userId: "user-1" }, { id: "desktop-2" });
    expect(rows[0]).toMatchObject({ sessionId: "desktop-2", revokedAt: null });
    await expect(hub.authenticate(`Bearer ${token}`)).resolves.toMatchObject({ userId: "user-1" });

    await endUserDeviceSession(store, { id: "desktop-2", userId: "user-1" });
    await expect(hub.authenticate(`Bearer ${token}`)).resolves.toBeNull();
  });

  it("keeps a device paired before sessions were recorded until the user has no sign-in left", async () => {
    const { pair, store, rows, signedOutUsers } = setup();
    await pair("user-1", { session: "desktop" });
    rows[0]!.sessionId = null;
    await pair("user-2");
    rows[1]!.sessionId = null;

    await endUserDeviceSession(store, { id: "phone", userId: "user-1" });
    expect(rows.map((row) => row.revokedAt === null)).toEqual([true, true]);

    signedOutUsers.add("user-1");
    await endUserDeviceSession(store, { id: "desktop", userId: "user-1" });
    expect(rows.map((row) => row.revokedAt === null)).toEqual([false, true]);
  });

  it("refuses a device paired before sessions were recorded once no sign-in is left", async () => {
    const { pair, hub, rows, signedOutUsers } = setup();
    const { token } = await (await pair("user-1")).json();
    rows[0]!.sessionId = null;
    await expect(hub.authenticate(`Bearer ${token}`)).resolves.toMatchObject({ userId: "user-1" });

    signedOutUsers.add("user-1");
    await expect(hub.authenticate(`Bearer ${token}`)).resolves.toBeNull();
    expect(rows[0]).toMatchObject({ revokedBy: "session" });
  });

  it("leaves a device a new sign-in tied while the old sign-out was ending it", async () => {
    const { pair, store, rows, signedOutUsers, prisma } = setup();
    await pair("user-1");
    rows[0]!.sessionId = null;
    signedOutUsers.add("user-1");
    const findMany = prisma.userDevice.findMany.bind(prisma.userDevice);
    prisma.userDevice.findMany = (async (args: Parameters<typeof findMany>[0]) => {
      const found = await findMany(args);
      rows[0]!.sessionId = "desktop-2";
      return found;
    }) as typeof findMany;

    await endUserDeviceSession(store, { id: "phone", userId: "user-1" });
    expect(rows[0]).toMatchObject({ sessionId: "desktop-2", revokedAt: null });
  });

  it("ties a device paired before sessions were recorded to its desktop's sign-in", async () => {
    const { pair, app, store, rows, events } = setup();
    const { deviceId, token } = await (await pair("user-1", { session: "desktop" })).json();
    rows[0]!.sessionId = null;
    const tie = (user: string | null, authorization = `Bearer ${token}`, session = "desktop") =>
      app.request("/api/devices/self/session", {
        method: "POST",
        headers: {
          authorization,
          ...(user ? { "x-test-user": user, "x-test-session": session } : {}),
        },
      });

    expect((await tie(null)).status).toBe(401);
    expect((await tie("user-1", "Bearer wrong")).status).toBe(401);
    expect((await tie("user-2")).status).toBe(403);
    expect(rows[0]!.sessionId).toBeNull();

    expect((await tie("user-1")).status).toBe(204);
    expect((await tie("user-1", `Bearer ${token}`, "phone")).status).toBe(204);
    expect(rows[0]!.sessionId).toBe("desktop");
    expect(events.filter((event) => event.type === "device.tied")).toMatchObject([
      { type: "device.tied", userId: "user-1", metadata: { deviceId } },
    ]);

    await endUserDeviceSession(store, { id: "desktop", userId: "user-1" });
    expect(rows[0]!.revokedAt).toBeInstanceOf(Date);
  });

  it("ends a computer tied to a sign-in that signed out while it was tying", async () => {
    const { pair, app, rows } = setup();
    const { token } = await (await pair("user-1")).json();
    rows[0]!.sessionId = null;
    const response = await app.request("/api/devices/self/session", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-test-user": "user-1",
        "x-test-session": "desktop-ended",
      },
    });
    expect(response.status).toBe(401);
    expect(rows[0]).toMatchObject({ sessionId: "desktop-ended", revokedBy: "session" });
  });

  it("refuses a pairing whose sign-in ended after request authentication", async () => {
    const { pair, rows } = setup();
    const response = await pair("user-1", { session: "desktop-ended" });
    expect(response.status).toBe(401);
    expect(rows).toEqual([]);
  });

  it("stops accepting a device once the sign-in that paired it expires", async () => {
    const { pair, hub, sessions } = setup();
    const { token } = await (await pair("user-1", { session: "desktop" })).json();
    await expect(hub.authenticate(`Bearer ${token}`)).resolves.toMatchObject({ userId: "user-1" });
    sessions.set("desktop", new Date(Date.now() - 1));
    await expect(hub.authenticate(`Bearer ${token}`)).resolves.toBeNull();
  });

  it("tells a device held by another process why it was revoked", async () => {
    const { app, attach } = setup();
    const socket = await attach("device-9");
    const response = await app.request(USER_DEVICE_DISCONNECT_PATH, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "device-9", reason: "session-ended" }),
    });
    expect(response.status).toBe(204);
    expect(socket.sent).toContainEqual({ type: "revoked", reason: "session-ended" });
  });

  it("reports when the forwarded disconnect reaches a process without the socket", async () => {
    const { app } = setup();
    const response = await app.request(USER_DEVICE_DISCONNECT_PATH, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "device-9" }),
    });
    expect(response.status).toBe(409);
  });
});

describe("internal forwarding endpoint", () => {
  it("requires the derived forward secret", async () => {
    const { app } = setup();
    const forward = (authorization: string) =>
      app.request(USER_DEVICE_FORWARD_PATH, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          deviceId: "device-1",
          userId: "user-1",
          connectionId: "c",
          request: { method: "environment", botId: "bot-1" },
        }),
      });
    expect((await forward("Bearer wrong")).status).toBe(401);
    // Authorized, but this process holds no such connection.
    expect((await forward(`Bearer ${secret}`)).status).toBe(409);
  });
});
