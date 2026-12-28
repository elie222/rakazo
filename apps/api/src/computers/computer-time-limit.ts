import type { SandboxProvider } from "@rakazo/adapter-kit";
import { sandboxHourlyPriceMicros, sandboxKindCapabilities } from "@rakazo/adapters";
import type { ComputerStatus } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { computerFundedSeconds, computerRunEndsAt } from "@rakazo/db";

/** Below this, the time a stopped computer's credits allow is worth showing before it starts. */
const SHOWN_BELOW_SECONDS = 60 * 60;

/**
 * Where a credit-charged computer stops while it runs, or how long its credits allow before it
 * starts. Neither for one the deployment does not charge.
 */
export async function computerTimeLimit(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  scope: { spaceId: string; userId: string },
  computer: {
    id: string;
    kind: string;
    state: string;
    ownConnection: boolean;
    size: string;
    runningSize: string | null;
  },
): Promise<Pick<ComputerStatus, "endsAt" | "availableSeconds">> {
  const sized = sandboxKindCapabilities(computer.kind).sizedUsage;
  const hourMicros = sandboxHourlyPriceMicros(deps.sandbox, {
    ...computer,
    size: sized ? (computer.runningSize ?? computer.size) : null,
  });
  if (hourMicros <= 0) return {};
  if (computer.state === "running") {
    const endsAt = await computerRunEndsAt(deps.prisma, computer.id);
    return endsAt ? { endsAt: endsAt.toISOString() } : {};
  }
  if (computer.state !== "stopped" && computer.state !== "suspended") return {};
  const funded = await computerFundedSeconds(deps.prisma, scope, hourMicros);
  return funded !== null && funded < SHOWN_BELOW_SECONDS ? { availableSeconds: funded } : {};
}
