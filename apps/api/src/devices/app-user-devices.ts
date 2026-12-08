import {
  BROWSER_EGRESS_RUN_TRIGGERS,
  browserEgressBotScope,
  browserEgressSetting,
  createBrowserEgressRelay,
  UserDeviceHub,
  UserDevices,
  userDeviceForwardSecret,
  userDeviceInternalAddress,
} from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import type { AppEnv } from "../env.js";

export async function appUserDevices(prisma: PrismaClient, env: AppEnv, signal: AbortSignal) {
  const userDeviceSecret = userDeviceForwardSecret(env.encryptionKey);
  const address = await userDeviceInternalAddress(env);
  const userDeviceHub = env.userDevicesEnabled ? new UserDeviceHub({ prisma, address }) : undefined;
  const userDevices = userDeviceHub
    ? new UserDevices({ prisma, forwardSecret: userDeviceSecret, hub: userDeviceHub })
    : undefined;
  const browserEgress =
    userDevices &&
    createBrowserEgressRelay({
      secret: userDeviceSecret,
      address,
      devices: userDevices,
      async authorize(grant, host) {
        const run = await runAsSystem("check an active browser route", () =>
          prisma.run.findFirst({
            where: {
              id: grant.runId,
              botId: grant.botId,
              userId: grant.userId,
              trigger: { in: BROWSER_EGRESS_RUN_TRIGGERS },
              status: "running",
              leaseFence: grant.fence,
              leaseExpiresAt: { gt: new Date() },
              bot: browserEgressBotScope(grant.userId),
            },
            select: { bot: { select: { browserEgress: true } } },
          }),
        );
        const setting = browserEgressSetting(run?.bot.browserEgress);
        return setting?.deviceId === grant.deviceId && setting.hosts.includes(host);
      },
    });
  signal.addEventListener("abort", () => browserEgress?.close(), { once: true });
  const deviceUpgrade = userDeviceHub && {
    handleUpgrade: (...args: Parameters<UserDeviceHub["handleUpgrade"]>) => {
      if (!browserEgress?.handleUpgrade(...args)) userDeviceHub.handleUpgrade(...args);
    },
  };
  return { userDeviceSecret, userDeviceHub, userDevices, deviceUpgrade };
}
