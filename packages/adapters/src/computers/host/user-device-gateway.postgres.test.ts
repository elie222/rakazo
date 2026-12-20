import { EventEmitter } from "node:events";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, installSecurityEventStore } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { UserDeviceSocket } from "./user-device-gateway.js";
import {
  createUserDeviceToken,
  hashUserDeviceToken,
  UserDeviceHub,
  UserDeviceOfflineError,
  UserDevices,
  userDeviceForwardSecret,
} from "./user-device-gateway.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

class Socket extends EventEmitter implements UserDeviceSocket {
  sent: Array<{ type: string; id?: string }> = [];
  constructor(readonly reply = "ok") {
    super();
  }
  send(data: string) {
    const message = JSON.parse(data);
    this.sent.push(message);
    if (message.type === "request") {
      queueMicrotask(() => {
        for (const frame of [{ value: this.reply }, { done: true }])
          this.emit("message", JSON.stringify({ type: "frame", id: message.id, frame }));
      });
    }
  }
  close() {
    this.emit("close");
  }
  ping() {}
  terminate() {
    this.close();
  }
}

describePostgres("user devices (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `device-user-${suffix}`;
  let prisma: PrismaClient;
  let raw: PrismaClient;
  let close: () => Promise<void>;
  const hubs: UserDeviceHub[] = [];

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    raw = db.prisma;
    prisma = asSystem(db.prisma);
    await prisma.user.create({
      data: { id: userId, name: "Device owner", email: `${userId}@example.test` },
    });
    close = async () => {
      await Promise.all(hubs.map((hub) => hub.close()));
      await prisma.user.deleteMany({ where: { id: userId } });
      await db.prisma.$disconnect();
      await db.pool.end();
    };
  });
  afterAll(async () => close?.());

  it("routes a user's request through the connection row and forgets revoked devices", async () => {
    const session = await prisma.session.create({
      data: {
        id: `${suffix}-route-session`,
        token: `${suffix}-route-session-token`,
        userId,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const token = createUserDeviceToken();
    const device = await prisma.userDevice.create({
      data: {
        userId,
        name: "Laptop",
        platform: "linux",
        tokenHash: hashUserDeviceToken(token),
        sessionId: session.id,
      },
    });
    const hub = new UserDeviceHub({ prisma: raw, address: "http://127.0.0.1:1" });
    hubs.push(hub);
    const authenticated = await hub.authenticate(`Bearer ${token}`);
    expect(authenticated).toMatchObject({ id: device.id, userId });
    await hub.attach(authenticated!, new Socket());
    // A reconnect replaces the row rather than adding one.
    const socket = new Socket();
    await hub.attach(authenticated!, socket);
    expect(await prisma.userDeviceConnection.count({ where: { deviceId: device.id } })).toBe(1);

    const gateway = new UserDevices({
      prisma: raw,
      forwardSecret: userDeviceForwardSecret("k"),
      hub,
    });
    await expect(gateway.connected(userId)).resolves.toMatchObject({ deviceId: device.id });
    await expect(gateway.pairedSince(userId)).resolves.toEqual(device.createdAt);
    await expect(gateway.list(userId)).resolves.toEqual([
      { deviceId: device.id, name: "Laptop", platform: "linux", connected: true, bound: true },
    ]);
    await prisma.userDeviceConnection.update({
      where: { deviceId: device.id },
      data: { heartbeatAt: new Date(Date.now() - 10 * 60_000) },
    });
    await expect(gateway.list(userId)).resolves.toEqual([
      { deviceId: device.id, name: "Laptop", platform: "linux", connected: false, bound: false },
    ]);
    await prisma.userDeviceConnection.update({
      where: { deviceId: device.id },
      data: { heartbeatAt: new Date() },
    });
    const values: unknown[] = [];
    for await (const value of gateway.request(
      userId,
      { method: "environment", botId: "bot" },
      new AbortController().signal,
    ))
      values.push(value);
    expect(values).toEqual(["ok"]);

    await prisma.userDevice.update({ where: { id: device.id }, data: { revokedAt: new Date() } });
    await expect(gateway.connected(userId)).resolves.toBeNull();
    await expect(gateway.pairedSince(userId)).resolves.toBeNull();
    await expect(hub.authenticate(`Bearer ${token}`)).resolves.toBeNull();
  });

  async function connectTwoComputers() {
    const session = await prisma.session.create({
      data: {
        id: createUserDeviceToken(),
        token: createUserDeviceToken(),
        userId,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const pair = (name: string, createdAt: Date, sessionId: string | null) =>
      prisma.userDevice.create({
        data: {
          userId,
          sessionId,
          name,
          platform: "linux",
          tokenHash: hashUserDeviceToken(createUserDeviceToken()),
          createdAt,
        },
      });
    // A saved desktop can reconnect before it ties its legacy pairing to the current sign-in.
    const laptop = await pair("Laptop", new Date(Date.now() - 2000), null);
    const desk = await pair("Desk PC", new Date(Date.now() - 1000), session.id);
    const hub = new UserDeviceHub({
      prisma: raw,
      address: "http://127.0.0.1:1",
      // Keep the hub from refreshing the deliberately stale row during the test.
      pingIntervalMs: 60_000,
    });
    onTestFinished(async () => {
      await hub.close();
      await prisma.userDevice.deleteMany({ where: { id: { in: [laptop.id, desk.id] } } });
      await prisma.session.delete({ where: { id: session.id } });
    });
    const gateway = new UserDevices({ prisma: raw, forwardSecret: "k", hub });
    const deskSocket = new Socket();
    await hub.attach(laptop, new Socket());
    await hub.attach(desk, deskSocket);
    const expireLaptop = () =>
      prisma.userDeviceConnection.update({
        where: { deviceId: laptop.id },
        data: { heartbeatAt: new Date(Date.now() - 10 * 60_000) },
      });
    return { hub, gateway, laptop, desk, deskSocket, expireLaptop };
  }

  it("keeps the earliest-paired connected computer as the default across reconnects", async () => {
    const { hub, gateway, laptop, desk, expireLaptop } = await connectTwoComputers();
    for (const reconnecting of [desk, laptop, desk]) {
      await hub.attach(reconnecting, new Socket());
      await expect(gateway.connected(userId)).resolves.toMatchObject({ deviceId: laptop.id });
    }
    await expireLaptop();
    await expect(gateway.connected(userId)).resolves.toMatchObject({ deviceId: desk.id });
    await hub.attach(laptop, new Socket());
    await expect(gateway.connected(userId)).resolves.toMatchObject({ deviceId: laptop.id });
  });

  it("does not reroute a request for a computer with a stale heartbeat to the default", async () => {
    const { gateway, laptop, desk, deskSocket, expireLaptop } = await connectTwoComputers();
    await expireLaptop();
    await expect(gateway.connected(userId)).resolves.toMatchObject({ deviceId: desk.id });
    const request = gateway.request(
      userId,
      { method: "environment", botId: "fixture" },
      new AbortController().signal,
      laptop.id,
    );
    await expect(request[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(
      UserDeviceOfflineError,
    );
    expect(deskSocket.sent).toEqual([]);
  });

  it("keeps mobile rows out of the legacy computer gateway", async () => {
    const hub = new UserDeviceHub({ prisma: raw, address: "http://127.0.0.1:1" });
    hubs.push(hub);
    const gateway = new UserDevices({ prisma: raw, forwardSecret: "k", hub });
    const token = createUserDeviceToken();
    const mobile = await prisma.userDevice.create({
      data: {
        userId,
        name: "Phone",
        platform: "android",
        kind: "mobile",
        tokenHash: hashUserDeviceToken(token),
        createdAt: new Date(0),
      },
    });
    const computerId = `legacy-${suffix}`;
    const computerToken = createUserDeviceToken();
    const computerTokenHash = hashUserDeviceToken(computerToken);
    const pairedAt = new Date(1000);
    const session = await prisma.session.create({
      data: {
        id: `legacy-session-${suffix}`,
        token: `legacy-session-token-${suffix}`,
        userId,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    try {
      await prisma.userDevice.create({
        data: {
          id: computerId,
          userId,
          name: "Legacy computer",
          platform: "win32",
          tokenHash: computerTokenHash,
          createdAt: pairedAt,
          sessionId: session.id,
        },
      });
      const authenticated = await hub.authenticate(`Bearer ${computerToken}`);
      expect(authenticated).toMatchObject({ id: computerId, userId, platform: "win32" });
      await hub.attach(authenticated!, new Socket());
      await prisma.userDeviceConnection.create({
        data: { deviceId: mobile.id, connectionId: `mobile-${suffix}`, address: hub.address },
      });
      await expect(hub.authenticate(`Bearer ${token}`)).resolves.toBeNull();
      await expect(gateway.connected(userId, mobile.id)).resolves.toBeNull();
      await expect(gateway.connected(userId)).resolves.toMatchObject({ deviceId: computerId });
      await expect(gateway.pairedSince(userId)).resolves.toEqual(pairedAt);
      await expect(gateway.list(userId)).resolves.toMatchObject([
        { deviceId: computerId, bound: true },
      ]);
      await expect(gateway.connected("other-user", computerId)).resolves.toBeNull();
    } finally {
      await prisma.userDevice.deleteMany({ where: { id: { in: [mobile.id, computerId] } } });
    }
  });

  it("revokes a connected device once the sign-in that paired it is gone", async () => {
    const session = await prisma.session.create({
      data: {
        id: `${suffix}-session`,
        token: `${suffix}-session-token`,
        userId,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const token = createUserDeviceToken();
    const device = await prisma.userDevice.create({
      data: {
        userId,
        name: "Desktop",
        platform: "darwin",
        tokenHash: hashUserDeviceToken(token),
        sessionId: session.id,
      },
    });
    const hub = new UserDeviceHub({
      prisma: raw,
      address: "http://127.0.0.1:1",
      pingIntervalMs: 50,
    });
    hubs.push(hub);
    const authenticated = await hub.authenticate(`Bearer ${token}`);
    expect(authenticated).toMatchObject({ id: device.id });
    const socket = new Socket();
    socket.ping = () => socket.emit("pong");
    await hub.attach(authenticated!, socket);

    installSecurityEventStore(raw);
    // Deleted without the sign-out hook, as if its cleanup had failed.
    await prisma.session.delete({ where: { id: session.id } });
    await vi.waitFor(() =>
      expect(socket.sent).toContainEqual({ type: "revoked", reason: "session-ended" }),
    );
    const revoked = await prisma.userDevice.findUniqueOrThrow({ where: { id: device.id } });
    expect(revoked.revokedAt).toBeInstanceOf(Date);
    // Heartbeats overlap: a later one can close the socket for the revoke an earlier one
    // made while that one is still writing its security event.
    await vi.waitFor(() =>
      expect(
        prisma.securityEvent.count({
          where: {
            type: "device.revoked",
            userId,
            metadata: { path: ["deviceId"], equals: device.id },
          },
        }),
      ).resolves.toBe(1),
    );
    installSecurityEventStore(undefined);
    await expect(hub.authenticate(`Bearer ${token}`)).resolves.toBeNull();
  });

  it("closes a device whose sign-out landed while it was connecting", async () => {
    const session = await prisma.session.create({
      data: {
        id: `${suffix}-racing`,
        token: `${suffix}-racing-token`,
        userId,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const token = createUserDeviceToken();
    const device = await prisma.userDevice.create({
      data: {
        userId,
        name: "Desktop",
        platform: "darwin",
        tokenHash: hashUserDeviceToken(token),
        sessionId: session.id,
      },
    });
    const hub = new UserDeviceHub({ prisma: raw, address: "http://127.0.0.1:1" });
    hubs.push(hub);
    const authenticated = await hub.authenticate(`Bearer ${token}`);
    expect(authenticated).toMatchObject({ id: device.id });

    // Sign-out revokes it after authentication but before the socket is attached.
    await prisma.session.delete({ where: { id: session.id } });
    await prisma.userDevice.update({
      where: { id: device.id },
      data: { revokedAt: new Date(), revokedBy: "session" },
    });
    const socket = new Socket();
    await hub.attach(authenticated!, socket);
    expect(socket.sent).toContainEqual({ type: "revoked", reason: "session-ended" });
    await expect(
      new UserDevices({ prisma: raw, forwardSecret: "k", hub }).connected(userId),
    ).resolves.toBeNull();
  });

  it("routes default and explicit owner requests to the authenticated computer socket", async () => {
    const owners = [`route-a-${suffix}`, `route-b-${suffix}`] as const;
    const hub = new UserDeviceHub({ prisma: raw, address: "http://127.0.0.1:1" });
    const gateway = new UserDevices({ prisma: raw, forwardSecret: "fixture", hub });
    try {
      for (const owner of owners) {
        await prisma.user.create({
          data: {
            id: owner,
            name: "Owner",
            email: `${owner}@example.test`,
            sessions: {
              create: {
                id: `session-${owner}`,
                token: createUserDeviceToken(),
                expiresAt: new Date(Date.now() + 300_000),
              },
            },
          },
        });
      }
      await prisma.userDevice.create({
        data: {
          userId: owners[0],
          sessionId: `session-${owners[0]}`,
          name: "Device",
          platform: "linux",
          kind: "mobile",
          createdAt: new Date(0),
          tokenHash: hashUserDeviceToken(createUserDeviceToken()),
        },
      });
      async function connect(owner: string, reply: string, time: number) {
        const token = createUserDeviceToken();
        const device = await prisma.userDevice.create({
          data: {
            userId: owner,
            sessionId: `session-${owner}`,
            name: "Device",
            platform: "linux",
            kind: "computer",
            createdAt: new Date(time),
            tokenHash: hashUserDeviceToken(token),
          },
        });
        const authenticated = await hub.authenticate(`Bearer ${token}`);
        expect(authenticated).toMatchObject({ id: device.id, userId: owner });
        const socket = new Socket(reply);
        await hub.attach(authenticated!, socket);
        return { owner, id: device.id, socket };
      }
      const first = await connect(owners[0], "A first", 1000);
      const extra = await connect(owners[0], "A second", 2000);
      const second = await connect(owners[1], "B only", 3000);
      const sockets = [first.socket, extra.socket, second.socket];
      const deliveries = () =>
        sockets.map((s) => s.sent.filter((m) => m.type === "request").length);
      for (const [target, selected] of [
        [first, undefined],
        [extra, extra.id],
        [second, undefined],
      ] as const) {
        const before = deliveries();
        const frames: unknown[] = [];
        const request = gateway.request(
          target.owner,
          { method: "environment", botId: "fixture" },
          new AbortController().signal,
          selected,
        );
        for await (const value of request) frames.push(value);
        expect(frames).toEqual([target.socket.reply]);
        expect(deliveries()).toEqual(
          before.map((n, i) => n + Number(sockets[i] === target.socket)),
        );
      }
    } finally {
      await hub.close();
      await prisma.user.deleteMany({ where: { id: { in: [...owners] } } });
    }
  });

  it("deletes devices and their connections with the user", async () => {
    const other = `${userId}-gone`;
    await prisma.user.create({
      data: { id: other, name: "Gone", email: `${other}@example.test` },
    });
    const device = await prisma.userDevice.create({
      data: { userId: other, name: "Desktop", platform: "win32", tokenHash: `${suffix}-gone` },
    });
    await prisma.userDeviceConnection.create({
      data: { deviceId: device.id, connectionId: `${suffix}-c`, address: "http://127.0.0.1:1" },
    });
    await prisma.user.delete({ where: { id: other } });
    expect(await prisma.userDevice.count({ where: { id: device.id } })).toBe(0);
    expect(await prisma.userDeviceConnection.count({ where: { deviceId: device.id } })).toBe(0);
  });
});
