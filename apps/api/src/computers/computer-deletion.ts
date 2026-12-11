import type { AdapterContext, AgentHomeStore, SandboxProvider } from "@rakazo/adapter-kit";
import { isSandboxGoneError, removeAgentHome, toComputerRef } from "@rakazo/adapters";
import type { HeldLease, PrismaClient } from "@rakazo/db";
import { assertLeaseHeld, recordComputerRunEnd } from "@rakazo/db";

export const DELETABLE_COMPUTER_SELECT = {
  id: true,
  spaceId: true,
  homeKey: true,
  kind: true,
  providerRef: true,
  bots: { select: { id: true } },
  memberBotId: true,
} as const;

/**
 * Destroys a computer no bot uses: its sandbox at the provider, then its saved home, then its row.
 * Its usage records stay. Returns whether its row was deleted: false, changing nothing, while a bot
 * is still on it, and false when the row changed during the teardown.
 */
export async function deleteUnusedComputer(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider; home: AgentHomeStore; dataDir: string },
  computer: {
    id: string;
    spaceId: string;
    homeKey: string;
    kind: string;
    providerRef: string | null;
    bots: { id: string }[];
    /** A member's own computer for a private bot, which that bot still uses. */
    memberBotId: string | null;
  },
  context: AdapterContext,
  lease?: Pick<HeldLease, "key" | "fence">,
): Promise<boolean> {
  if (computer.bots.length || computer.memberBotId) return false;
  if (computer.providerRef) {
    await deps.sandbox
      .destroy(toComputerRef(computer), context, { discardUnsaved: true })
      .catch((error: unknown) => {
        if (!isSandboxGoneError(error)) throw error;
      });
  }
  // An interrupted stop can leave a run open on a computer that no longer has a sandbox.
  await recordComputerRunEnd(deps.prisma, computer, "deleted");
  await removeAgentHome(deps.home, computer.homeKey, deps.dataDir);
  // The row holds the stored home's key, so the stored copy is unreadable from here on.
  const deleted = await deps.prisma.$transaction(async (tx) => {
    if (lease) await assertLeaseHeld(tx, lease);
    return tx.computer.deleteMany({
      where: {
        id: computer.id,
        providerRef: computer.providerRef,
        bots: { none: {} },
        memberBotId: null,
      },
    });
  });
  return deleted.count === 1;
}
