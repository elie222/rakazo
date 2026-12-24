import {
  currentSaveLimit,
  DISK_WARNING_PERCENT,
  diskUsedPercent,
  holdsUserControl,
  sandboxKindCapabilities,
} from "@rakazo/adapters";
import type { ComputerStatus } from "@rakazo/contracts";
import { ComputerBackupSchema, ComputerHomeInventorySchema } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readJsonColumn, runsOnComputer } from "@rakazo/db";

/** What this bot is doing with its computer: which run holds it, and whether one waits for a person. */
export async function resolveComputerWork(
  prisma: Pick<PrismaClient, "computerExecutionLease" | "run">,
  input: {
    computer: Parameters<typeof runsOnComputer>[0] | null | undefined;
    botId: string;
    botName: string;
  },
): Promise<ComputerWork> {
  const { computer } = input;
  if (!computer) return { busyBotName: null, takeoverRequested: false };
  const [lease, waiting] = await Promise.all([
    prisma.computerExecutionLease.findUnique({
      where: { computerId_botId: { computerId: computer.id, botId: input.botId } },
      select: { expiresAt: true, runId: true },
    }),
    prisma.run.findFirst({
      where: { botId: input.botId, status: "waiting_takeover", AND: [runsOnComputer(computer)] },
      select: { id: true, userId: true },
    }),
  ]);
  const run = lease
    ? await prisma.run.findUnique({ where: { id: lease.runId }, select: { status: true } })
    : null;
  const leaseActive = Boolean(lease && lease.expiresAt.getTime() > Date.now());
  const runActive = Boolean(
    run?.status && (ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status),
  );
  // A run lets go of its computer a moment after it ends, and nothing signals that release, so
  // the lease an ended run still holds is not work. A lease with no run is a boot, a reset, an
  // update or a teaching session.
  const heldWithoutRun = leaseActive && !run;
  const working = run?.status !== "waiting_takeover" && (runActive || heldWithoutRun);
  return {
    busyBotName: working ? input.botName : null,
    takeoverRequested: Boolean(waiting),
    takeoverUserId: waiting?.userId ?? null,
  };
}

interface ComputerWork {
  busyBotName: string | null;
  takeoverRequested: boolean;
  /** The person the waiting run asked for help. Only they may answer it. */
  takeoverUserId?: string | null;
}

/**
 * Twice what the slowest provider allows for creating a machine. A restore renews the claim, so an
 * older one is a start whose process died: the row stays "booting" until another start takes over.
 */
const DEAD_START_MS = 30 * 60_000;

/** Only an explicit null confirms a first boot with no machine to stop. */
export function providerAllowsForceRestart(computer: {
  kind: string;
  providerRef?: string | null;
}): boolean {
  const capabilities = sandboxKindCapabilities(computer.kind);
  return (
    !capabilities.unavailable &&
    !capabilities.runsOnUserMachine &&
    (capabilities.forceRestart || computer.providerRef === null)
  );
}

export function toComputerStatus(
  botId: string,
  computer: {
    id?: string;
    kind: string;
    state: string;
    scope: string;
    controlHolder: string;
    controlBotId?: string | null;
    homeRevision: string;
    homeSaveLimit?: unknown;
    homeStorageRevision?: string | null;
    homeInventory?: unknown;
    homeRevisionAt?: Date | null;
    screenGeneration?: number;
    providerRef?: string | null;
    maintenanceId?: string | null;
    updatedAt?: Date;
    diskUsedBytes?: bigint | null;
    diskFreeBytes?: bigint | null;
    diskDismissedPercent?: number | null;
    controlUserId?: string | null;
    controlLeaseId?: string | null;
    userId?: string | null;
  } | null,
  work: ComputerWork = { busyBotName: null, takeoverRequested: false },
  shared = false,
  viewerId?: string,
): ComputerStatus {
  const controlledByOther = Boolean(
    viewerId && computer?.controlHolder === "user" && !holdsUserControl(computer, viewerId),
  );
  // Only the holder learns their lease, the one their screen hands back when it closes.
  const ownLeaseId =
    viewerId &&
    computer?.controlHolder === "user" &&
    computer.controlBotId === botId &&
    computer.controlLeaseId &&
    holdsUserControl(computer, viewerId)
      ? computer.controlLeaseId
      : undefined;
  const startDied =
    computer?.state === "booting" &&
    computer.updatedAt !== undefined &&
    Date.now() - computer.updatedAt.getTime() >= DEAD_START_MS;
  const kind = computer?.kind ?? "fake";
  const capabilities = sandboxKindCapabilities(kind);
  const state = capabilities.unavailable
    ? "stopped"
    : computer?.maintenanceId
      ? "booting"
      : computer?.state === "quarantined" || startDied
        ? "error"
        : computer?.state === "suspending"
          ? "running"
          : computer?.state === "stopped" ||
              computer?.state === "booting" ||
              computer?.state === "running" ||
              computer?.state === "suspended" ||
              computer?.state === "error"
            ? computer.state
            : "stopped";
  const inventory =
    computer?.id && computer.homeStorageRevision && computer.homeInventory
      ? readJsonColumn(
          ComputerHomeInventorySchema.nullable(),
          computer.homeInventory,
          { table: "computers", column: "homeInventory", id: computer.id },
          { fallback: null },
        )
      : null;
  const limit = computer && currentSaveLimit(computer);
  const selected = limit?.selected?.[limit.limit];
  const maximum = limit?.limit === "bytes" ? limit.maxBytes : limit?.maxFiles;
  const diskPercent = computer ? diskUsedPercent(computer) : null;
  const diskFull =
    diskPercent !== null &&
    diskPercent >= DISK_WARNING_PERCENT &&
    diskPercent > (computer?.diskDismissedPercent ?? 0);
  const forceRestartUnavailable =
    !computer ||
    !providerAllowsForceRestart(computer) ||
    computer.state === "quarantined" ||
    Boolean(computer.maintenanceId);
  return {
    botId,
    ...(computer?.id ? { computerId: computer.id } : {}),
    ...(shared ? { shared } : {}),
    ...(controlledByOther ? { controlledByOther } : {}),
    ...(ownLeaseId ? { controlLeaseId: ownLeaseId } : {}),
    mode: computer && computer.scope !== "team" ? "dedicated" : "team",
    kind,
    state,
    controlHolder: (computer?.controlHolder ?? "none") as ComputerStatus["controlHolder"],
    controlBotId: computer?.controlBotId ?? null,
    // Skip and I'm done are answered only by the person the bot asked, so anyone else is told
    // nothing is pending for them and offers Hand back control instead.
    takeoverRequested: work.takeoverRequested && (!viewerId || work.takeoverUserId === viewerId),
    screenAvailable: !computer?.maintenanceId && (state === "running" || state === "booting"),
    screenWidth: capabilities.screen.width,
    screenHeight: capabilities.screen.height,
    homeRevision: computer?.homeRevision ?? null,
    busyBotName: work.busyBotName,
    canUpdate: capabilities.inPlaceUpdate,
    ...(capabilities.inPlaceUpdate && (computer?.state === "suspending" || startDied)
      ? { repairBlocked: true }
      : {}),
    ...(forceRestartUnavailable ? { forceRestartUnavailable: true } : {}),
    terminalAvailable: capabilities.terminal,
    ...(capabilities.runsOnUserMachine ? { runsOnUserMachine: true } : {}),
    ...(inventory && inventory.revision === computer?.homeStorageRevision
      ? { backup: ComputerBackupSchema.parse(inventory) }
      : {}),
    ...(limit
      ? {
          backupLimit: {
            unit: limit.limit,
            // Individual file caps can also reject an export below the workspace budget.
            maximum:
              selected !== undefined && maximum !== undefined && selected > maximum
                ? maximum
                : undefined,
            selected,
            groups: limit.selected?.groups,
            lastSavedAt: computer?.homeRevisionAt?.toISOString(),
          },
        }
      : {}),
    ...(diskFull ? { diskFullPercent: diskPercent } : {}),
  };
}
