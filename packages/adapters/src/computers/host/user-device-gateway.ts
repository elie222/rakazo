import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { UserDeviceSummary } from "@rakazo/contracts";
import { DESKTOP_INVOCATIONS_HEADER, USER_DEVICE_CONNECT_PATH } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { WebSocketServer } from "ws";
import type { DesktopAction } from "../../devices/execution/desktop-observe-grant.js";
import { desktopEnrollment } from "../../devices/execution/desktop-observe-grant.js";
import { revokeSignedOut } from "../../devices/registry/paired-device-session-revocation.js";
import {
  forgetPairedDesktopConnection,
  forgetPairedDesktopConnections,
  readPairedDesktopConnectionSession,
  recordPairedDesktopConnection,
  refreshPairedDesktopConnections,
} from "../../devices/registry/paired-device-socket-records.js";
import type { UserDeviceRoute } from "../../devices/transport/desktop-forwarding.js";
import {
  DesktopDeviceForwarder,
  DesktopDispatchRefusal,
  DesktopHostResponseError,
  DISCONNECTED_MESSAGE,
  forwardedDesktopStream,
  MAX_MESSAGE_BYTES,
  UserDeviceOfflineError,
} from "../../devices/transport/desktop-forwarding.js";
import type { HostComputerFrame, HostComputerRequest } from "./host-computer-protocol.js";
import {
  desktopInvocationCapability,
  HOST_COMPUTER_MAX_BYTES,
  hostComputerDeadlineMs,
} from "./host-computer-protocol.js";
import type {
  UserDevice,
  UserDeviceGateway,
  UserDeviceRevokeReason,
} from "./user-device-protocol.js";
import { USER_DEVICE_REVOKED_HEADER, userDeviceClientMessage } from "./user-device-protocol.js";

export type { UserDeviceRoute } from "../../devices/transport/desktop-forwarding.js";
export {
  DESKTOP_ERROR_ORIGIN_HEADER,
  USER_DEVICE_DISCONNECT_PATH,
  USER_DEVICE_FORWARD_PATH,
  USER_DEVICE_OFFLINE_MESSAGE,
  UserDeviceOfflineError,
  userDeviceDisconnectBody,
  userDeviceForwardBody,
  userDeviceForwardSecret,
  userDeviceInternalAddress,
  validUserDeviceForwardSecret,
} from "../../devices/transport/desktop-forwarding.js";

const REVOKED_MESSAGE = "This computer was disconnected from Rakazo.";
export const USER_DEVICE_LIMIT = 10;
const PING_INTERVAL_MS = 25_000;
/** A connection row older than this has lost its holding process. */
const STALE_AFTER_MS = 3 * PING_INTERVAL_MS;

export function createUserDeviceToken(): string {
  return randomBytes(32).toString("hex");
}

export function hashUserDeviceToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function userDeviceBearer(header: string | null | undefined): string | null {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(header ?? "");
  return match?.[1] ?? null;
}

/** The subset of a `ws` socket the hub uses, so tests can pass a fake. */
export interface UserDeviceSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  ping(): void;
  terminate(): void;
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "pong", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

interface AuthenticatedDevice {
  id: string;
  userId: string;
  name: string;
  platform: string;
}

interface LiveDevice {
  device: AuthenticatedDevice;
  connectionId: string;
  socket: UserDeviceSocket;
  pending: Map<string, FrameQueue>;
  alive: boolean;
  invocationMethods: ReadonlySet<string>;
}

/** Why a device was revoked, as the device is told. */
function revokeReason(revokedBy: string | null): UserDeviceRevokeReason | undefined {
  return revokedBy === "session" ? "session-ended" : undefined;
}

/**
 * Holds the live device sockets of one API process. Connections are recorded in the database
 * with this process's internal address so the worker and other API processes can forward.
 */
export class UserDeviceHub {
  readonly address: string;
  private readonly live = new Map<string, LiveDevice>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  private readonly timer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    private readonly deps: {
      prisma: PrismaClient;
      address: string;
      pingIntervalMs?: number;
    },
  ) {
    this.address = deps.address;
    this.timer = setInterval(() => void this.heartbeat(), deps.pingIntervalMs ?? PING_INTERVAL_MS);
    this.timer.unref();
  }

  async authenticate(header: string | null | undefined): Promise<AuthenticatedDevice | null> {
    return (await this.lookup(header)).device ?? null;
  }

  /** The device a token belongs to, or why it was turned away. */
  private async lookup(
    header: string | null | undefined,
  ): Promise<{ device?: AuthenticatedDevice; reason?: UserDeviceRevokeReason }> {
    const token = userDeviceBearer(header);
    if (!token) return {};
    const hash = hashUserDeviceToken(token);
    const device = await runAsSystem("authenticate a user device", () =>
      this.deps.prisma.userDevice.findUnique({
        where: { tokenHash: hash },
        select: {
          id: true,
          userId: true,
          name: true,
          platform: true,
          tokenHash: true,
          revokedAt: true,
          revokedBy: true,
          sessionId: true,
        },
      }),
    );
    // The lookup is by hash; compare again in constant time so a lookup quirk never authorizes.
    if (!device || !timingSafeEqual(Buffer.from(device.tokenHash), Buffer.from(hash))) return {};
    if (device.revokedAt) return { reason: revokeReason(device.revokedBy) };
    if ((await revokeSignedOut(this.deps.prisma, [device])).length)
      return { reason: "session-ended" };
    return {
      device: {
        id: device.id,
        userId: device.userId,
        name: device.name,
        platform: device.platform,
      },
    };
  }

  /** Node `upgrade` listener for the device socket path; every other upgrade is refused. */
  handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Until ws takes over the socket, a client reset (say during the token lookup) would
    // otherwise crash the process.
    const onError = (error: Error) =>
      getLogger().warn("user device upgrade socket error", { error });
    socket.on("error", onError);
    const reject = (status: number, text: string, reason?: UserDeviceRevokeReason) => {
      const why = reason ? `${USER_DEVICE_REVOKED_HEADER}: ${reason}\r\n` : "";
      socket.end(
        `HTTP/1.1 ${status} ${text}\r\n${why}Connection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    };
    const path = new URL(request.url ?? "/", "http://device").pathname;
    if (path !== USER_DEVICE_CONNECT_PATH || this.closed) return reject(404, "Not Found");
    void this.lookup(request.headers.authorization)
      .then(({ device, reason }) => {
        if (!device) return reject(401, "Unauthorized", reason);
        socket.off("error", onError);
        this.wss.handleUpgrade(request, socket, head, (ws) => {
          const advertised = request.headers[DESKTOP_INVOCATIONS_HEADER];
          const methods =
            typeof advertised === "string"
              ? advertised.split(",").map((method) => method.trim())
              : [];
          void this.attach(device, ws, methods).catch((error) => {
            getLogger().error("user device attach failed", error);
            ws.close(1011, "Unavailable");
          });
        });
      })
      .catch((error) => {
        getLogger().error("user device upgrade failed", error);
        reject(500, "Internal Server Error");
      });
  };

  /** Registers a connected device socket; a newer socket for the same device replaces the older. */
  async attach(
    device: AuthenticatedDevice,
    socket: UserDeviceSocket,
    methods: readonly string[] = [],
  ): Promise<string> {
    const connectionId = randomUUID();
    const entry: LiveDevice = {
      device,
      connectionId,
      socket,
      pending: new Map(),
      alive: true,
      invocationMethods: new Set(methods),
    };
    const previous = this.live.get(device.id);
    this.live.set(device.id, entry);
    if (previous) this.drop(previous, DISCONNECTED_MESSAGE, [4000, "Replaced"]);
    socket.on("pong", () => {
      entry.alive = true;
    });
    socket.on("message", (data) => this.receive(entry, data));
    // An oversized or malformed frame must close this device, never crash the process.
    socket.on("error", (error) => {
      getLogger().warn("user device socket error", { error });
      socket.terminate();
    });
    socket.on("close", () => {
      if (this.live.get(device.id) !== entry) return;
      this.drop(entry, DISCONNECTED_MESSAGE);
    });
    const now = new Date();
    await recordPairedDesktopConnection(this.deps.prisma, {
      deviceId: device.id,
      connectionId,
      address: this.address,
      now,
    });
    // A sign-out that revoked this device while it was connecting found no socket to close.
    const current = await readPairedDesktopConnectionSession(this.deps.prisma, device.id);
    if (current?.revokedAt) this.disconnect(device.id, revokeReason(current.revokedBy));
    else if (current && (await revokeSignedOut(this.deps.prisma, [current])).length)
      this.disconnect(device.id, "session-ended");
    return connectionId;
  }

  holds(route: UserDeviceRoute): boolean {
    const entry = this.live.get(route.deviceId);
    return Boolean(
      entry && entry.connectionId === route.connectionId && entry.device.userId === route.userId,
    );
  }

  /** Raw HostComputerFrame values from the device for one request. */
  async *frames(
    route: UserDeviceRoute,
    request: HostComputerRequest,
    signal: AbortSignal,
  ): AsyncIterable<unknown> {
    const entry = this.live.get(route.deviceId);
    if (!entry || !this.holds(route)) throw new UserDeviceOfflineError();
    signal.throwIfAborted();
    const capability = desktopInvocationCapability(request);
    if (capability && !entry.invocationMethods.has(capability))
      throw new DesktopDispatchRefusal(
        "This Desktop version cannot verify this approved operation.",
      );
    const id = randomUUID();
    const queue = new FrameQueue();
    entry.pending.set(id, queue);
    const abort = () => queue.fail(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    let finished = false;
    try {
      entry.socket.send(JSON.stringify({ type: "request", id, request }));
      for await (const frame of queue) {
        if (isTerminal(frame)) finished = true;
        yield frame;
        if (finished) return;
      }
    } finally {
      signal.removeEventListener("abort", abort);
      entry.pending.delete(id);
      // Aborted, timed out, or the consumer stopped early: tell the device to stop the work.
      if (!finished && !queue.lost && this.live.get(route.deviceId) === entry) {
        try {
          entry.socket.send(JSON.stringify({ type: "cancel", id }));
        } catch {
          // The socket is closing; its close handler fails the rest.
        }
      }
    }
  }

  /** NDJSON stream of frames for a forwarded request; a failure becomes an error frame. */
  stream(
    route: UserDeviceRoute,
    request: HostComputerRequest,
    signal: AbortSignal,
    identifyHostErrors = false,
  ): Response {
    if (!this.holds(route)) return new Response(null, { status: 409 });
    return forwardedDesktopStream(
      signal,
      (linked) => this.frames(route, request, linked),
      identifyHostErrors,
    );
  }

  /** Closes this process's socket for a device and fails its in-flight requests. */
  disconnect(deviceId: string, reason?: UserDeviceRevokeReason): void {
    const entry = this.live.get(deviceId);
    if (!entry) return;
    try {
      entry.socket.send(JSON.stringify({ type: "revoked", reason }));
    } catch {
      // Closing anyway.
    }
    this.drop(entry, REVOKED_MESSAGE, [4001, "Revoked"]);
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    const entries = [...this.live.values()];
    for (const entry of entries)
      this.drop(entry, DISCONNECTED_MESSAGE, [1001, "Server restarting"]);
    this.wss.close();
    if (entries.length)
      await forgetPairedDesktopConnections(
        this.deps.prisma,
        entries.map((entry) => entry.connectionId),
      ).catch(() => undefined);
  }

  private receive(entry: LiveDevice, data: unknown) {
    const text = String(data);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const message = userDeviceClientMessage.safeParse(parsed);
    if (!message.success) return;
    entry.pending.get(message.data.id)?.push(message.data.frame, text.length);
  }

  /** Forgets a connection and fails its requests; without a close code the socket is dead and is terminated. */
  private drop(entry: LiveDevice, message: string, close?: [code: number, reason: string]) {
    if (this.live.get(entry.device.id) === entry) this.live.delete(entry.device.id);
    for (const queue of entry.pending.values()) queue.fail(new Error(message), true);
    entry.pending.clear();
    try {
      if (close) entry.socket.close(...close);
      else entry.socket.terminate();
    } catch {
      entry.socket.terminate();
    }
    void forgetPairedDesktopConnection(this.deps.prisma, entry.connectionId).catch((error) =>
      getLogger().warn("user device connection cleanup failed", { error }),
    );
  }

  private async heartbeat() {
    const entries = [...this.live.values()];
    for (const entry of entries) {
      if (!entry.alive) {
        this.drop(entry, DISCONNECTED_MESSAGE);
        continue;
      }
      entry.alive = false;
      try {
        entry.socket.ping();
      } catch {
        this.drop(entry, DISCONNECTED_MESSAGE);
      }
    }
    const live = [...this.live.values()];
    if (!live.length) return;
    try {
      const now = new Date();
      const devices = await refreshPairedDesktopConnections(
        this.deps.prisma,
        live.map((entry) => ({ deviceId: entry.device.id, connectionId: entry.connectionId })),
        now,
      );
      // A revoke whose direct disconnect did not reach this process still closes here.
      for (const device of devices.filter((device) => device.revokedAt))
        this.disconnect(device.id, revokeReason(device.revokedBy));
      const signedOut = await revokeSignedOut(
        this.deps.prisma,
        devices.filter((device) => !device.revokedAt),
      );
      for (const id of signedOut) this.disconnect(id, "session-ended");
    } catch (error) {
      getLogger().warn("user device heartbeat failed", { error });
    }
  }
}

/**
 * Reaches the requesting user's connected device from any API or worker process: directly when
 * this process holds the socket, otherwise over internal HTTP to the process that does.
 */
export class UserDevices implements UserDeviceGateway {
  private readonly forwarder: DesktopDeviceForwarder;

  constructor(
    private readonly deps: {
      prisma: PrismaClient;
      /** userDeviceForwardSecret(ENCRYPTION_KEY). */
      forwardSecret: string;
      /** Present in API processes, which hold device sockets. */
      hub?: UserDeviceHub;
      fetch?: typeof fetch;
    },
  ) {
    this.forwarder = new DesktopDeviceForwarder(deps.forwardSecret, deps.fetch);
  }

  async connected(userId: string, deviceId?: string): Promise<UserDevice | null> {
    const route = await this.route(userId, deviceId);
    return route && { deviceId: route.deviceId, name: route.name, platform: route.platform };
  }

  desktopGrantRevision(userId: string, deviceId: string, action: DesktopAction) {
    return desktopEnrollment(this.deps.prisma, { userId, deviceId }, action);
  }

  hasOtherVerifiedWriter(userId: string, deviceId: string) {
    return runAsSystem("check the owner's other paired desktop write modes", async () =>
      Boolean(
        await this.deps.prisma.desktopActionV1Grant.findFirst({
          where: { deviceId: { not: deviceId }, device: { userId, revokedAt: null } },
          select: { deviceId: true },
        }),
      ),
    );
  }

  /** Revokes the user's devices whose pairing sign-in ended while they were offline. */
  async releaseSignedOut(userId: string): Promise<void> {
    const devices = await runAsSystem("find a user's signed-in devices", () =>
      this.deps.prisma.userDevice.findMany({
        where: { userId, revokedAt: null },
        select: { id: true, userId: true, sessionId: true },
      }),
    );
    for (const id of await revokeSignedOut(this.deps.prisma, devices))
      await this.disconnect(id, "session-ended");
  }

  /** The user's paired devices, newest first, each with its own live connection. */
  async list(userId: string): Promise<UserDeviceSummary[]> {
    const devices = await runAsSystem("list a user's devices", () =>
      this.deps.prisma.userDevice.findMany({
        where: { userId, revokedAt: null },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          platform: true,
          connections: {
            where: { heartbeatAt: { gt: new Date(Date.now() - STALE_AFTER_MS) } },
            select: { deviceId: true },
          },
        },
      }),
    );
    const bound = await this.connected(userId);
    return devices.map((device) => ({
      deviceId: device.id,
      name: device.name,
      platform: device.platform,
      connected: device.connections.length > 0,
      bound: device.id === bound?.deviceId,
    }));
  }

  async pairedSince(userId: string): Promise<Date | null> {
    const device = await runAsSystem("find a user's paired device", () =>
      this.deps.prisma.userDevice.findFirst({
        where: { userId, revokedAt: null },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true },
      }),
    );
    return device?.createdAt ?? null;
  }

  async *request<T>(
    userId: string,
    request: HostComputerRequest,
    signal: AbortSignal,
    deviceId?: string,
  ): AsyncIterable<T> {
    const body = JSON.stringify(request);
    if (Buffer.byteLength(body) > HOST_COMPUTER_MAX_BYTES)
      throw new Error("Request to your computer is too large");
    const route = await this.route(userId, deviceId);
    if (!route) throw new UserDeviceOfflineError();
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(hostComputerDeadlineMs(request)),
    ]);
    const target = { deviceId: route.deviceId, userId, connectionId: route.connectionId };
    const holder = this.deps.hub;
    if (holder?.holds(target)) {
      yield* framesToValues<T>(holder.frames(target, request, deadline), deadline, true);
    } else {
      yield* framesToValues<T>(
        this.forwarder.frames(route.address, target, request, deadline),
        deadline,
        false,
      );
    }
  }

  /** Closes the device's socket wherever it is held. Best effort; heartbeats close it otherwise. */
  async disconnect(deviceId: string, reason?: UserDeviceRevokeReason): Promise<void> {
    this.deps.hub?.disconnect(deviceId, reason);
    const connection = await runAsSystem("find a user device connection", () =>
      this.deps.prisma.userDeviceConnection.findUnique({ where: { deviceId } }),
    );
    if (!connection || connection.address === this.deps.hub?.address) return;
    await this.forwarder.disconnect(connection.address, deviceId, reason);
  }

  private async route(userId: string, deviceId?: string) {
    const connection = await runAsSystem("find a user's connected device", () =>
      this.deps.prisma.userDeviceConnection.findFirst({
        where: {
          heartbeatAt: { gt: new Date(Date.now() - STALE_AFTER_MS) },
          device: { userId, revokedAt: null },
          ...(deviceId !== undefined ? { deviceId } : {}),
        },
        // Pairing order, not connection time, so a reconnect never moves bots to another computer.
        orderBy: [{ device: { createdAt: "asc" } }, { deviceId: "asc" }],
        include: { device: { select: { name: true, platform: true } } },
      }),
    );
    if (!connection) return null;
    return {
      deviceId: connection.deviceId,
      connectionId: connection.connectionId,
      address: connection.address,
      name: connection.device.name,
      platform: connection.device.platform,
    };
  }
}

async function* framesToValues<T>(
  frames: AsyncIterable<unknown>,
  signal: AbortSignal,
  localHolder: boolean,
): AsyncIterable<T> {
  for await (const raw of frames) {
    signal.throwIfAborted();
    const frame = hostFrame<T>(raw);
    if (!frame) throw new Error("Your computer sent an invalid response");
    if ("error" in frame) {
      if (
        !localHolder &&
        raw &&
        typeof raw === "object" &&
        "reportedBy" in raw &&
        raw.reportedBy === "socket-holder"
      )
        throw new DesktopDispatchRefusal(frame.error);
      if (
        localHolder ||
        (raw && typeof raw === "object" && "reportedBy" in raw && raw.reportedBy === "desktop")
      )
        throw new DesktopHostResponseError(frame.error);
      throw new Error(frame.error);
    }
    if ("heartbeat" in frame) continue;
    if ("done" in frame) return;
    yield frame.value;
  }
  signal.throwIfAborted();
  throw new Error(DISCONNECTED_MESSAGE);
}

function hostFrame<T>(value: unknown): HostComputerFrame<T> | null {
  if (!value || typeof value !== "object") return null;
  const frame = value as Record<string, unknown>;
  if (typeof frame.error === "string") return { error: frame.error };
  if (frame.heartbeat === true) return { heartbeat: true };
  if (frame.done === true) return { done: true };
  if ("value" in frame) return { value: frame.value as T };
  return null;
}

function isTerminal(frame: unknown) {
  const parsed = hostFrame(frame);
  return !parsed || "error" in parsed || "done" in parsed;
}

/** Buffers device frames for one request until its consumer reads them. */
class FrameQueue implements AsyncIterable<unknown> {
  private readonly items: Array<{ frame: unknown; size: number }> = [];
  private bytes = 0;
  private error: unknown;
  private failed = false;
  /** The connection went away, so there is no device to cancel on. */
  lost = false;
  private wake?: () => void;

  push(frame: unknown, size: number) {
    if (this.failed) return;
    this.bytes += size;
    if (this.bytes > 2 * MAX_MESSAGE_BYTES) {
      this.fail(new Error("Response from your computer is too large"));
      return;
    }
    this.items.push({ frame, size });
    this.wake?.();
  }

  fail(error: unknown, lost = false) {
    if (this.failed) return;
    this.failed = true;
    this.lost = lost;
    this.error = error;
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.failed) throw this.error;
      const next = this.items.shift();
      if (next) {
        this.bytes -= next.size;
        yield next.frame;
        continue;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = undefined;
    }
  }
}
