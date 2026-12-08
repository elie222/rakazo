import { BrowserEgressApproval } from "@rakazo/contracts";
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

export const BROWSER_EGRESS_RUN_TRIGGERS = ["user", "routine", "follow_up"];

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
    hosts.every((host) => current.hosts.includes(host))
  );
}
