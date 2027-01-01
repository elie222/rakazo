import type { SandboxProvider } from "@rakazo/adapter-kit";
import { sandboxHourlyPriceMicros, sandboxKindCapabilities } from "@rakazo/adapters";
import type { ComputerStatus } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  COMPUTER_START_MIN_SECONDS,
  computerFundedSeconds,
  computerRunEndsAt,
  planComputerSize,
} from "@rakazo/db";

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
  const running = computer.state === "running";
  if (!running && computer.state !== "stopped" && computer.state !== "suspended") return {};
  // A stopped computer starts at the size its Space or owner chose, whatever its last one was.
  const size = running
    ? (computer.runningSize ?? computer.size)
    : await planComputerSize(deps.prisma, computer.id);
  const hourMicros = sandboxHourlyPriceMicros(deps.sandbox, {
    ...computer,
    size: sandboxKindCapabilities(computer.kind).sizedUsage ? size : null,
  });
  if (hourMicros <= 0) return {};
  if (running) {
    const endsAt = await computerRunEndsAt(deps.prisma, computer.id);
    return endsAt ? { endsAt: endsAt.toISOString() } : {};
  }
  const funded = await computerFundedSeconds(deps.prisma, scope, hourMicros);
  return funded !== null && funded >= COMPUTER_START_MIN_SECONDS && funded < SHOWN_BELOW_SECONDS
    ? { availableSeconds: funded }
    : {};
}
