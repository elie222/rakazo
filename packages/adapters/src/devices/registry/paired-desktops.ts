import type { UserDeviceSummary } from "@rakazo/contracts";
import { PAIRED_DEVICE_KIND } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { desktopHeartbeatAfter } from "../transport/desktop-presence.js";

// The list and the route both prefer the earliest pairing, even after a reconnect.
const oldestPairing = { createdAt: "asc" } as const;
const idTieBreak = "asc";

function pairedDesktopWhere(userId: string) {
  return { userId, revokedAt: null, kind: PAIRED_DEVICE_KIND.computer };
}

/** Paired computers, newest first, including those currently offline. */
export async function listPairedDesktops(
  prisma: PrismaClient,
  userId: string,
): Promise<UserDeviceSummary[]> {
  const devices = await runAsSystem("list a user's devices", () =>
    prisma.userDevice.findMany({
      where: pairedDesktopWhere(userId),
      orderBy: [oldestPairing, { id: idTieBreak }],
      select: {
        id: true,
        name: true,
        platform: true,
        connections: {
          where: { heartbeatAt: { gt: desktopHeartbeatAfter() } },
          select: { deviceId: true },
        },
      },
    }),
  );
  const bound = devices.find((device) => device.connections.length > 0);
  return devices.reverse().map((device) => ({
    deviceId: device.id,
    name: device.name,
    platform: device.platform,
    connected: device.connections.length > 0,
    bound: device === bound,
  }));
}

export async function pairedDesktopSince(
  prisma: PrismaClient,
  userId: string,
  deviceId?: string,
): Promise<Date | null> {
  const device = await runAsSystem("find a user's paired device", () =>
    prisma.userDevice.findFirst({
      where: {
        ...pairedDesktopWhere(userId),
        ...(deviceId !== undefined ? { id: deviceId } : {}),
      },
      orderBy: oldestPairing,
      select: { createdAt: true },
    }),
  );
  return device?.createdAt ?? null;
}

export async function findPairedDesktopRoute(
  prisma: PrismaClient,
  userId: string,
  deviceId?: string,
) {
  const connection = await runAsSystem("find a user's connected device", () =>
    prisma.userDeviceConnection.findFirst({
      where: {
        heartbeatAt: { gt: desktopHeartbeatAfter() },
        device: pairedDesktopWhere(userId),
        ...(deviceId !== undefined ? { deviceId } : {}),
      },
      orderBy: [{ device: oldestPairing }, { deviceId: idTieBreak }],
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
