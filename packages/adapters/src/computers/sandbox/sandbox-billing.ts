import type { ComputerRef, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { SandboxAllowanceUsedError } from "@rakazo/adapter-kit";
import { DevSandboxSizeSchema } from "@rakazo/contracts";
import type { ComputerTime, PrismaClient } from "@rakazo/db";
import {
  computerHourPriceMicros,
  computerStartFunded,
  computerTimeLeft,
  recordComputerRunStart,
} from "@rakazo/db";
import { scheduleComputerBillingCheck } from "../computer-idle-schedule.js";
import { sandboxKindCapabilities } from "./sandbox-kind-capabilities.js";

type BillingDeps = { prisma: PrismaClient; sandbox: SandboxProvider };

/**
 * What an hour of this computer costs on the credit ledger, in micros. Host computers and ones on
 * the owner's own provider account cost the deployment nothing, so they are only recorded.
 */
export function sandboxHourlyPriceMicros(
  sandbox: SandboxProvider,
  computer: Pick<ComputerRef, "kind" | "ownConnection"> & { size?: string | null },
): number {
  if (computer.ownConnection || sandboxKindCapabilities(computer.kind).runsOnUserMachine) return 0;
  if (!sandbox.billsWhileRunning?.(computer)) return 0;
  return computerHourPriceMicros(DevSandboxSizeSchema.safeParse(computer.size).data) ?? 0;
}

/**
 * The time left on a computer's running stretch, renewing its credit hold near the end. Null,
 * without a database read, for one that never bills, and for a stretch the ledger does not hold.
 */
export async function billedComputerTimeLeft(
  deps: BillingDeps,
  computer: Pick<ComputerRef, "id" | "kind" | "ownConnection">,
): Promise<ComputerTime | null> {
  const hourMicros = sandboxHourlyPriceMicros(deps.sandbox, computer);
  if (!hourMicros) return null;
  return computerTimeLeft(deps.prisma, computer.id, new Date(), hourMicros);
}

/**
 * Whether a computer's credit hold ran out and could not be renewed. Otherwise schedules the next
 * look before it runs out.
 */
export async function computerTimeUsedUp(
  deps: BillingDeps & { jobs: JobPublisher },
  computer: Pick<ComputerRef, "id" | "kind" | "ownConnection">,
): Promise<boolean> {
  const time = await billedComputerTimeLeft(deps, computer);
  if (time && !time.usedUp) scheduleComputerBillingCheck(deps.jobs, computer.id, time.checkAt);
  return time?.usedUp === true;
}

/**
 * Records a computer's new running stretch and holds its time on the credit ledger, at the size
 * the stretch runs at, with a look scheduled before the hold runs out.
 */
export async function recordBilledRunStart(
  deps: BillingDeps & { jobs: JobPublisher },
  computer: Parameters<typeof recordComputerRunStart>[1] & { kind: string },
  startedAt: Date,
  previousEnd?: Parameters<typeof recordComputerRunStart>[3],
): Promise<void> {
  const size =
    computer.runningSizeSince?.getTime() === startedAt.getTime() ? computer.runningSize : null;
  const hourlyPriceMicros = sandboxHourlyPriceMicros(deps.sandbox, { ...computer, size });
  const time = await recordComputerRunStart(
    deps.prisma,
    { ...computer, hourlyPriceMicros },
    startedAt,
    previousEnd,
  );
  if (time) scheduleComputerBillingCheck(deps.jobs, computer.id, time.checkAt);
}

/** The hour Billing counts in: a Standard hour where sizes are priced apart. */
export function sandboxDisplayedHourMicros(sandbox: SandboxProvider): number {
  const sized = sandboxKindCapabilities(sandbox.describe().id).sizedUsage;
  return computerHourPriceMicros(sized ? "standard" : undefined) ?? 0;
}

/** Preserve the final fraction so clients can distinguish it from no time left. */
export function sandboxHoursLeft(leftMicros: number, hourMicros: number): number {
  const hours = hourMicros > 0 ? Math.max(0, leftMicros) / hourMicros : 0;
  if (hours < 0.1) return hours;
  return hours >= 1 ? Math.floor(hours) : Math.floor(hours * 10) / 10;
}

/**
 * Refuses a computer whose running stretch `id` has no time left, or, between stretches, one its
 * organization cannot fund a few minutes of for its owner. A provider that cannot confirm its size
 * is priced as the largest.
 */
export async function assertComputerTimeLeft(
  deps: BillingDeps,
  computer: {
    id?: string;
    spaceId: string;
    userId: string;
    kind: string;
    ownConnection?: boolean;
    size?: string | null;
  },
): Promise<void> {
  const size = sandboxKindCapabilities(computer.kind).sizedUsage ? computer.size : null;
  const hourMicros = sandboxHourlyPriceMicros(deps.sandbox, { ...computer, size });
  if (hourMicros <= 0) return;
  const time = computer.id
    ? await computerTimeLeft(deps.prisma, computer.id, new Date(), hourMicros)
    : null;
  const funded = time ? !time.usedUp : await computerStartFunded(deps.prisma, computer, hourMicros);
  if (!funded) throw new SandboxAllowanceUsedError();
}

/**
 * Refuses to start a computer at `size` that its organization cannot fund. Returns whether it
 * runs on its owner's own connection, for the later recheck.
 */
export async function assertComputerStartFunded(
  deps: BillingDeps,
  computer: { homeKey: string; kind: string; spaceId: string; userId: string },
  size: string,
): Promise<boolean> {
  const kind = (await deps.sandbox.provisionKind?.(computer.homeKey)) ?? computer.kind;
  const ownConnection = (await deps.sandbox.ownConnection?.(computer.homeKey)) ?? false;
  const { spaceId, userId } = computer;
  await assertComputerTimeLeft(deps, { spaceId, userId, kind, ownConnection, size });
  return ownConnection;
}
