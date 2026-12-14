import type { ComputerSize } from "@autobots/contracts";
import { ComputerSizeSchema } from "@autobots/contracts";
import type { PrismaClient } from "../database/client.js";

/**
 * The size a computer starts at: a size chosen for it alone before sizes were set per account
 * (anything but Standard), else its Space's, else its owner's.
 */
export async function startComputerSize(
  prisma: Pick<PrismaClient, "computer" | "user">,
  computerId: string,
): Promise<ComputerSize> {
  const computer = await prisma.computer.findUnique({
    where: { id: computerId },
    select: { size: true, userId: true, space: { select: { computerSize: true } } },
  });
  if (!computer) return "standard";
  if (computer.size !== "standard")
    return ComputerSizeSchema.catch("standard").parse(computer.size);
  const chosen =
    computer.space.computerSize ??
    (
      await prisma.user.findUnique({
        where: { id: computer.userId },
        select: { computerSize: true },
      })
    )?.computerSize ??
    "standard";
  return ComputerSizeSchema.catch("standard").parse(chosen);
}
