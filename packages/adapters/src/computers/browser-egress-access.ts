import type { BrowserEgressConsentProof } from "@rakazo/contracts";
import { BrowserEgressApproval, BrowserEgressHosts, PAIRED_DEVICE_KIND } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import type { UserDeviceGateway } from "./host/user-device-protocol.js";

/** A bot lending this machine's network is confined to its owner's dedicated computer. */
export function browserEgressBotScope(userId: string) {
  return {
    userId,
    archivedAt: null,
    computer: { userId, scope: "dedicated" },
    space: { memberships: { none: { userId: { not: userId } } } },
  } satisfies Prisma.BotWhereInput;
}

export const BROWSER_EGRESS_RUN_TRIGGERS = ["user", "routine", "follow_up"];

export function browserEgressDeviceScope(deviceId: string, userId: string) {
  return { id: deviceId, userId, kind: PAIRED_DEVICE_KIND.computer, revokedAt: null };
}

/** Unpairing updates this row. Hold it through writes that depend on the active pairing. */
export async function lockBrowserEgressPairing(
  tx: Prisma.TransactionClient,
  deviceId: string,
  userId: string,
) {
  const [paired] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM user_devices
    WHERE id = ${deviceId} AND "userId" = ${userId}
      AND kind = ${PAIRED_DEVICE_KIND.computer} AND "revokedAt" IS NULL
    FOR SHARE`;
  return Boolean(paired);
}

export function browserEgressApproval(value: unknown) {
  return BrowserEgressApproval.safeParse(value).data ?? null;
}

export function matchesBrowserEgressApproval(
  current: BrowserEgressApproval | null,
  expected: Pick<BrowserEgressApproval, "deviceId" | "revision">,
  hosts: readonly string[],
) {
  return (
    current?.revision === expected.revision &&
    current.deviceId === expected.deviceId &&
    (current.hosts.length === 0 ||
      (hosts.length > 0 && hosts.every((host) => current.hosts.includes(host))))
  );
}

export async function desktopHasBrowserApproval(
  devices: Pick<UserDeviceGateway, "request">,
  approval: {
    botId: string;
    deviceId: string;
    userId: string;
    runId?: string;
    hosts: string[];
    consent: BrowserEgressConsentProof;
  },
  signal: AbortSignal,
): Promise<boolean> {
  for await (const value of devices.request(
    approval.userId,
    {
      method: "browserEgressStatus",
      botId: approval.botId,
      runId: approval.runId,
      approvedHosts: approval.hosts,
      consent: approval.consent,
    },
    signal,
    approval.deviceId,
  )) {
    const approved = BrowserEgressHosts.safeParse(value).data;
    return (
      approved !== undefined &&
      (approved.length === 0
        ? approval.hosts.length === 0
        : approval.hosts.length > 0 && approval.hosts.every((host) => approved.includes(host)))
    );
  }
  return false;
}
