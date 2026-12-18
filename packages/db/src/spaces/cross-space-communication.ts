import type { Prisma, PrismaClient } from "../database/client.js";

/** Call within the delivery transaction to serialize against disabling either bot. */
export async function crossSpaceCommunicationAllowed(
  prisma: Pick<PrismaClient | Prisma.TransactionClient, "$queryRaw">,
  senderBotId: string,
  targetBotId: string,
): Promise<boolean> {
  const bots = await prisma.$queryRaw<
    Array<{
      id: string;
      spaceId: string;
      crossSpaceCommunication: boolean;
      access?: string;
      archivedAt: Date | null;
    }>
  >`
    SELECT id, "spaceId", "crossSpaceCommunication", "access", "archivedAt" FROM bots
    WHERE id = ${senderBotId} OR id = ${targetBotId}
    ORDER BY id FOR NO KEY UPDATE
  `;
  if (bots.length !== 2 || bots.some((bot) => bot.archivedAt || bot.access === "selected"))
    return false;
  return (
    bots[0]!.spaceId === bots[1]!.spaceId ||
    bots.every((bot) => bot.crossSpaceCommunication === true)
  );
}

export class CrossSpaceCommunicationBlockedError extends Error {
  constructor() {
    super("Cross-space bot communication is disabled.");
    this.name = "CrossSpaceCommunicationBlockedError";
  }
}
