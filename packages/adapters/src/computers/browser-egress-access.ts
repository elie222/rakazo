import { BrowserEgressSettings, PAIRED_DEVICE_KIND } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";

/** A bot lending this machine's network is confined to its owner's dedicated computer. */
export function browserEgressBotScope(userId: string) {
  return {
    userId,
    archivedAt: null,
    computer: { userId, scope: "dedicated" },
    space: { memberships: { none: { userId: { not: userId } } } },
  } satisfies Prisma.BotWhereInput;
}

export function browserEgressDeviceScope(userId: string, deviceId: string) {
  return { id: deviceId, userId, kind: PAIRED_DEVICE_KIND.computer, revokedAt: null } as const;
}

export const BROWSER_EGRESS_RUN_TRIGGERS = ["user", "routine", "follow_up"];

export function browserEgressSetting(value: unknown) {
  return BrowserEgressSettings.safeParse(value).data ?? null;
}
