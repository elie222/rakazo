import type { PrismaClient } from "@autobots/db";
import { runAsSystem } from "@autobots/db";

const connectedDeviceSession = {
  id: true,
  userId: true,
  revokedAt: true,
  revokedBy: true,
  sessionId: true,
} as const;

/** Persistent connection records; the transport still owns socket lifetime and revocation. */
export function recordPairedDesktopConnection(
  prisma: PrismaClient,
  {
    deviceId,
    connectionId,
    address,
    now,
  }: {
    deviceId: string;
    connectionId: string;
    address: string;
    now: Date;
  },
) {
  return runAsSystem("record a user device connection", () =>
    prisma.$transaction(async (tx) => {
      await tx.userDeviceConnection.upsert({
        where: { deviceId },
        create: { deviceId, connectionId, address, connectedAt: now, heartbeatAt: now },
        update: { connectionId, address, connectedAt: now, heartbeatAt: now },
      });
      await tx.userDevice.update({ where: { id: deviceId }, data: { lastSeenAt: now } });
    }),
  );
}

export function readPairedDesktopConnectionSession(prisma: PrismaClient, deviceId: string) {
  return runAsSystem("recheck a connected user device", () =>
    prisma.userDevice.findUnique({
      where: { id: deviceId },
      select: connectedDeviceSession,
    }),
  );
}

export function refreshPairedDesktopConnections(
  prisma: PrismaClient,
  live: readonly { deviceId: string; connectionId: string }[],
  now: Date,
) {
  return runAsSystem("refresh user device connections", () =>
    prisma.$transaction(async (tx) => {
      await tx.userDeviceConnection.updateMany({
        where: { connectionId: { in: live.map((entry) => entry.connectionId) } },
        data: { heartbeatAt: now },
      });
      await tx.userDevice.updateMany({
        where: { id: { in: live.map((entry) => entry.deviceId) } },
        data: { lastSeenAt: now },
      });
      return tx.userDevice.findMany({
        where: { id: { in: live.map((entry) => entry.deviceId) } },
        select: connectedDeviceSession,
      });
    }),
  );
}

export function forgetPairedDesktopConnection(prisma: PrismaClient, connectionId: string) {
  return runAsSystem("forget a user device connection", () =>
    prisma.userDeviceConnection.deleteMany({ where: { connectionId } }),
  );
}

export function forgetPairedDesktopConnections(prisma: PrismaClient, connectionIds: string[]) {
  return runAsSystem("forget user device connections", () =>
    prisma.userDeviceConnection.deleteMany({ where: { connectionId: { in: connectionIds } } }),
  );
}
