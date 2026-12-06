import type { AdapterContext } from "@rakazo/adapter-kit";
import {
  computerControlExpireJobKey,
  isSandboxProviderOutage,
  SandboxAllowanceUsedError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import type { ComputerUpdate } from "@rakazo/contracts";
import { ComputerUpdateSchema } from "@rakazo/contracts";
import { computerUsingRuns, QUEUE_HOLDING_RUN_STATUSES } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { draftRecordingsOfLeaseInTransaction, runsOnComputer, spaceTakesWork } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { announceUnsavedHome, scheduleComputerSleep } from "./computer-idle.js";
import {
  ComputerBusyError,
  ComputerSpaceDeletingError,
  computerReplacementRuns,
  replaceComputer,
} from "./computer-lifecycle.js";
import { sandboxKindCapabilities } from "./sandbox/sandbox-kind-capabilities.js";
import { endTeachingWithLease, revokeScreenControl } from "./screens/computer-control.js";

type Deps = Parameters<typeof replaceComputer>[0];
type QueueDeps = Pick<Deps, "prisma" | "jobs"> &
  Partial<Pick<Deps, "sandbox">> & {
    events?: Pick<ThreadEvents, "append" | "draftRecordingsOfLease">;
  };
const STALE_MS = 10 * 60_000;
// Far longer than any provider call should run. Past it, reconciliation assumes an
// interrupted worker's provider calls have ended.
const ABANDONED_MS = 60 * 60_000;
// reserving: claimed, provider release not started. revoking: call not returned.
// revoked: provider release returned, lease write still missing.
const UNCONFIRMED_HANDBACK_STATUSES = ["reserving", "revoking"] as const;
const PENDING_HANDBACK_STATUSES = ["reserving", "revoking", "revoked"] as const;

// A run waiting for someone's answer holds no compute. Once answered, it waits
// for the computer like any other run.
function botBusyForComputerRepair(inPlace: boolean): Prisma.BotWhereInput {
  return {
    OR: [
      { computerSwitching: true },
      {
        runs: {
          some: inPlace
            ? { status: { in: [...QUEUE_HOLDING_RUN_STATUSES] }, ...computerUsingRuns() }
            : computerReplacementRuns(),
        },
      },
    ],
  };
}

export async function hasComputerRepairConflict(
  prisma: PrismaClient,
  computerId: string,
  botId: string,
  inPlace: boolean,
): Promise<boolean> {
  const conflict = await prisma.computer.findFirst({
    where: {
      id: computerId,
      OR: [
        // resolveComputerWork reads this bot’s lease. A finished run releases it without
        // another signal, so a late cleanup must not keep the clients’ repair button disabled.
        { executionLeases: { some: { botId: { not: botId }, expiresAt: { gt: new Date() } } } },
        { bots: { some: botBusyForComputerRepair(inPlace) } },
      ],
    },
    select: { id: true },
  });
  return conflict !== null;
}

export function computerUpdateView(row: {
  action: string;
  id: string;
  botId: string;
  status: string;
  stage: string;
  computer: {
    scope: string;
    bots: { id: string; name: string }[];
    memberBot?: { id: string; name: string } | null;
  };
}): ComputerUpdate {
  const bots = row.computer.memberBot ? [row.computer.memberBot] : row.computer.bots;
  return ComputerUpdateSchema.parse({
    canReleaseReservation: false,
    action: row.action,
    id: row.id,
    botId: bots.some((bot) => bot.id === row.botId) ? row.botId : (bots[0]?.id ?? row.botId),
    name: bots.find((bot) => bot.id === row.botId)?.name ?? "",
    mode: row.computer.scope === "team" ? "team" : "dedicated",
    status: row.status,
    stage: row.stage,
  });
}

export async function queueComputerUpdate(
  deps: QueueDeps,
  computerId: string,
  botId: string,
  action: "update" | "recover" = "update",
) {
  const busy = (reason: string, details: Record<string, unknown> = {}, message?: string) => {
    getLogger().warn("computer.maintenance_refused", {
      "computer.id": computerId,
      "bot.id": botId,
      action,
      reason,
      ...details,
    });
    return new ComputerBusyError(message);
  };
  const prepared = await deps.prisma.$transaction(async (tx) => {
    // Mode switches lock this same row before marking a bot as switching.
    // The following statement then observes their committed reservation.
    await tx.$queryRaw`SELECT id FROM computers WHERE id = ${computerId} FOR UPDATE`;
    const computer = await tx.computer.findUniqueOrThrow({ where: { id: computerId } });
    const observed = {
      "computer.observed_state": computer.state,
      maintenanceReserved: Boolean(computer.maintenanceId),
      controlHolder: computer.controlHolder,
      controlLeasePresent: Boolean(computer.controlLeaseId),
      controlLeaseExpiresAt: computer.controlLeaseExpiresAt,
    };
    if (action === "update" && !sandboxKindCapabilities(computer.kind).inPlaceUpdate)
      throw new Error("Computer update is not available on this device");
    if (action === "recover" && computer.state === "suspending") {
      throw busy(
        "suspending",
        observed,
        "The computer is still shutting down. Try again after it stops.",
      );
    }
    const idleTakeover = computer.controlHolder === "user" && computer.controlBotId === botId;
    // Holder "none" plus a lease means a provider revoke failed and control may remain.
    if (computer.controlLeaseId && !idleTakeover) throw busy("screen_control", observed);

    let handback: IdleTakeoverHandback | null = null;
    if (idleTakeover) {
      const cleared = await tx.computer.updateMany({
        where: {
          id: computerId,
          controlHolder: "user",
          controlBotId: botId,
          controlLeaseId: computer.controlLeaseId,
        },
        data: computer.controlLeaseId
          ? { controlHolder: "none" }
          : {
              controlHolder: "none",
              controlLeaseExpiresAt: null,
              controlBotId: null,
            },
      });
      // The waiting-run check is this CAS: a run that attached loses the claim with it.
      if (cleared.count !== 1) throw busy("handback_claim_lost", observed);
      handback = {
        leaseId: computer.controlLeaseId,
        expiresAt: computer.controlLeaseExpiresAt,
        providerRef: computer.providerRef,
        kind: computer.kind,
        homeKey: computer.homeKey,
        spaceId: computer.spaceId,
        userId: computer.userId,
        botId,
      };
    }

    const revokeLeaseId = handback?.leaseId ?? null;
    // A member's computer is no bot's link: its own runs on the bot are what keep it busy.
    const memberBusy =
      computer.scope === "member" &&
      (await tx.run.findFirst({
        where: {
          AND: [runsOnComputer(computer)],
          status: { in: [...QUEUE_HOLDING_RUN_STATUSES] },
          ...computerUsingRuns(),
        },
        select: { id: true },
      }));
    if (memberBusy) throw busy("maintenance_claim_refused", observed);
    const update = await tx.computerUpdate.create({
      data: {
        computerId,
        botId,
        action,
        // Stay reserving until the provider release is attempted. Reconciliation gives that
        // takeover back. revoking is written before the call and is not proof of release.
        // revoked is written after the provider returns; reconciliation then clears the lease.
        ...(revokeLeaseId ? { status: "reserving" } : {}),
      },
    });
    const claimed = await tx.computer.updateMany({
      where: {
        id: computerId,
        maintenanceId: null,
        state: { notIn: ["booting", "suspending"] },
        controlHolder: { not: "user" },
        controlLeaseId: revokeLeaseId,
        executionLeases: { none: { expiresAt: { gt: new Date() } } },
        ...(computer.scope === "member"
          ? { memberBot: { id: botId, archivedAt: null, computerSwitching: false } }
          : {
              bots: {
                some: { id: botId, archivedAt: null },
                none: botBusyForComputerRepair(true),
              },
            }),
      },
      data: { maintenanceId: update.id },
    });
    if (claimed.count !== 1) throw busy("maintenance_claim_refused", observed);
    await tx.computerUpdate.updateMany({
      where: { computerId, status: "failed" },
      data: { status: "dismissed" },
    });
    const row = await tx.computerUpdate.findUniqueOrThrow({
      where: { id: update.id },
      include: {
        computer: {
          include: {
            bots: { where: { id: botId }, select: { id: true, name: true } },
            memberBot: { select: { id: true, name: true } },
          },
        },
      },
    });
    return { row, handback };
  });

  if (prepared.handback?.leaseId) {
    // Provider release is optional. CreateOS ignores a non-interactive release, and a host
    // whose provider has no release method resolves. Only a thrown release rolls the claim back.
    // Bound: provider methods use `this`, and a detached call throws before releasing.
    const releaseScreen = prepared.handback.providerRef
      ? deps.sandbox?.setScreenControl?.bind(deps.sandbox)
      : undefined;
    if (releaseScreen) {
      // Persist revoking before the provider call so a crash is visible. That status is not
      // proof of release: reconciliation gives the takeover back. After the provider returns,
      // persist revoked before the lease write so reconciliation can clear a confirmed release.
      const marked = await deps.prisma.computerUpdate.updateMany({
        where: { id: prepared.row.id, status: "reserving" },
        data: { status: "revoking" },
      });
      if (marked.count !== 1) {
        await undoQueuedMaintenance(deps.prisma, computerId, prepared.row.id, prepared.handback);
        throw busy("revoking_claim_lost", { updateId: prepared.row.id });
      }
      prepared.row.status = "revoking";
      const context: AdapterContext = {
        operationId: prepared.row.id,
        traceId: prepared.row.id,
        spaceId: prepared.handback.spaceId,
        userId: prepared.handback.userId,
        botId,
        signal: new AbortController().signal,
      };
      try {
        await revokeScreenControl(
          { prisma: deps.prisma, sandbox: deps.sandbox },
          { id: computerId, ...prepared.handback },
          context,
          prepared.handback.leaseId,
        );
      } catch (error) {
        getLogger().error("release own takeover before maintenance", error, {
          "computer.id": computerId,
          "bot.id": botId,
          updateId: prepared.row.id,
          action,
        });
        await undoQueuedMaintenance(deps.prisma, computerId, prepared.row.id, prepared.handback);
        throw busy("screen_release_failed", { updateId: prepared.row.id });
      }
      const confirmed = await deps.prisma.computerUpdate.updateMany({
        where: { id: prepared.row.id, status: "revoking" },
        data: { status: "revoked" },
      });
      if (confirmed.count !== 1) {
        // Reconciliation handed the takeover back while this call was pending. The provider
        // has now released, so clear that lease. Do not queue the update.
        const cleared = await releaseConfirmedHandback(
          deps.prisma,
          computerId,
          prepared.row.id,
          prepared.handback,
        );
        if (cleared) {
          await deps.jobs
            .cancel(computerControlExpireJobKey(computerId, prepared.handback.leaseId))
            .catch((error) => {
              getLogger().error("computer control expiry cancellation", error);
            });
          if (deps.events) {
            await endTeachingWithLease(
              { events: deps.events },
              prepared.handback.spaceId,
              prepared.handback.leaseId,
            ).catch((error) => getLogger().error("end teaching with maintenance hand back", error));
          }
        }
        throw busy("release_confirmation_lost", { updateId: prepared.row.id });
      }
      prepared.row.status = "revoked";
    }
    await deps.jobs
      .cancel(computerControlExpireJobKey(computerId, prepared.handback.leaseId))
      .catch((error) => {
        getLogger().error("computer control expiry cancellation", error);
      });
    const released = await deps.prisma.computer.updateMany({
      where: {
        id: computerId,
        maintenanceId: prepared.row.id,
        controlHolder: "none",
        // Takeover expiry can clear this lease after the reservation and before this write.
        // Control is already free in that case; discarding the update would report busy.
        OR: [{ controlLeaseId: prepared.handback.leaseId }, { controlLeaseId: null }],
      },
      data: {
        controlLeaseId: null,
        controlUserId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
      },
    });
    if (released.count !== 1) {
      if (prepared.row.status === "revoked") {
        await abandonRevokedHandback(deps.prisma, computerId, prepared.row.id, prepared.handback);
      } else {
        await undoQueuedMaintenance(deps.prisma, computerId, prepared.row.id, prepared.handback);
      }
      throw busy("control_lease_clear_refused", { updateId: prepared.row.id });
    }
    if (deps.events) {
      await endTeachingWithLease(
        { events: deps.events },
        prepared.handback.spaceId,
        prepared.handback.leaseId,
      ).catch((error) => getLogger().error("end teaching with maintenance hand back", error));
    }
    const queued = await deps.prisma.computerUpdate.updateMany({
      where: { id: prepared.row.id, status: prepared.row.status },
      data: { status: "queued" },
    });
    if (queued.count !== 1) {
      await dropMaintenanceReservation(deps.prisma, computerId, prepared.row.id);
      throw busy("queue_claim_lost", { updateId: prepared.row.id });
    }
    prepared.row.status = "queued";
  }
  if (prepared.handback) await recordTakeoverHandback(deps, botId, prepared.handback);

  // The reconciler republishes durable queued intent if publishing fails.
  await deps.jobs
    .enqueue({
      name: "computer.update",
      payload: { updateId: prepared.row.id },
      replaceKey: `computer.update:${prepared.row.id}`,
    })
    .catch(() => undefined);
  return computerUpdateView(prepared.row);
}

type IdleTakeoverHandback = {
  leaseId: string | null;
  expiresAt: Date | null;
  providerRef: string | null;
  kind: string;
  homeKey: string;
  spaceId: string;
  userId: string;
  botId: string;
};

async function undoQueuedMaintenance(
  prisma: PrismaClient,
  computerId: string,
  updateId: string,
  handback: IdleTakeoverHandback,
) {
  try {
    await prisma.$transaction(async (tx) => {
      const restored = await tx.computer.updateMany({
        where: {
          id: computerId,
          maintenanceId: updateId,
          controlHolder: "none",
          controlLeaseId: handback.leaseId,
        },
        data: {
          maintenanceId: null,
          controlHolder: "user",
          controlBotId: handback.botId,
        },
      });
      if (restored.count !== 1) {
        await tx.computer.updateMany({
          where: { id: computerId, maintenanceId: updateId },
          data: { maintenanceId: null },
        });
      }
      await tx.computerUpdate.deleteMany({
        where: { id: updateId, status: { in: [...UNCONFIRMED_HANDBACK_STATUSES] } },
      });
    });
  } catch (error) {
    getLogger().error("undo maintenance takeover", error);
    await prisma.computerUpdate
      .updateMany({
        where: { id: updateId, status: { in: ["queued", "reserving", "revoking"] } },
        data: { status: "dismissed" },
      })
      .catch(() => undefined);
    await prisma.computer
      .updateMany({
        where: { id: computerId, maintenanceId: updateId },
        data: { maintenanceId: null },
      })
      .catch(() => undefined);
  }
}

async function dropMaintenanceReservation(
  prisma: PrismaClient,
  computerId: string,
  updateId: string,
) {
  await prisma.$transaction(async (tx) => {
    await tx.computer.updateMany({
      where: { id: computerId, maintenanceId: updateId },
      data: { maintenanceId: null },
    });
    await tx.computerUpdate.deleteMany({
      where: { id: updateId, status: { in: [...PENDING_HANDBACK_STATUSES] } },
    });
  });
}

async function releaseConfirmedHandback(
  prisma: PrismaClient,
  computerId: string,
  updateId: string,
  handback: IdleTakeoverHandback,
): Promise<boolean> {
  if (!handback.leaseId) return false;
  // The lease may still sit on the maintenance claim, or reconciliation may have given it
  // back to the user. The screen is already released, so clear that lease. Skip a newer
  // maintenance claim.
  try {
    const cleared = await prisma.computer.updateMany({
      where: {
        id: computerId,
        controlLeaseId: handback.leaseId,
        controlBotId: handback.botId,
        OR: [{ maintenanceId: updateId }, { maintenanceId: null, controlHolder: "user" }],
      },
      data: {
        maintenanceId: null,
        controlHolder: "none",
        controlLeaseId: null,
        controlUserId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
      },
    });
    return cleared.count === 1;
  } catch (error) {
    getLogger().error("release confirmed takeover", error);
    return false;
  }
}

async function abandonRevokedHandback(
  prisma: PrismaClient,
  computerId: string,
  updateId: string,
  handback: IdleTakeoverHandback,
) {
  try {
    await prisma.$transaction(async (tx) => {
      await clearRevokedTakeover(tx, computerId, updateId, handback.botId);
      await tx.computerUpdate.deleteMany({
        where: { id: updateId, status: { in: [...PENDING_HANDBACK_STATUSES] } },
      });
    });
  } catch (error) {
    getLogger().error("abandon revoked takeover", error);
    await prisma.computerUpdate
      .updateMany({
        where: { id: updateId, status: { in: ["reserving", "revoking"] } },
        data: { status: "dismissed" },
      })
      .catch(() => undefined);
    await prisma
      .$transaction((tx) => clearRevokedTakeover(tx, computerId, updateId, handback.botId))
      .catch(() => undefined);
  }
}

async function clearRevokedTakeover(
  tx: Prisma.TransactionClient,
  computerId: string,
  updateId: string,
  botId: string,
) {
  const where = {
    id: computerId,
    maintenanceId: updateId,
    controlHolder: "none",
    controlBotId: botId,
  };
  const held = await tx.computer.findFirst({
    where,
    select: { spaceId: true, controlLeaseId: true },
  });
  const cleared = await tx.computer.updateMany({
    where,
    data: {
      maintenanceId: null,
      controlHolder: "none",
      controlLeaseId: null,
      controlUserId: null,
      controlLeaseExpiresAt: null,
      controlBotId: null,
    },
  });
  if (cleared.count === 1) {
    // The lease is gone, so the teaching recording made under it ends with it.
    if (held?.controlLeaseId) {
      await draftRecordingsOfLeaseInTransaction(tx, {
        spaceId: held.spaceId,
        leaseId: held.controlLeaseId,
      });
    }
    return;
  }
  await tx.computer.updateMany({
    where: { id: computerId, maintenanceId: updateId },
    data: { maintenanceId: null },
  });
}

async function recordTakeoverHandback(
  deps: QueueDeps,
  botId: string,
  handback: IdleTakeoverHandback,
) {
  if (!deps.events || !deps.prisma.bot) return;
  try {
    const bot = await deps.prisma.bot.findFirst({
      where: { id: botId },
      select: { thread: { select: { id: true } } },
    });
    if (!bot?.thread) return;
    await deps.events.append({
      spaceId: handback.spaceId,
      threadId: bot.thread.id,
      botId,
      type: "computer.takeover.released",
      payload: { holder: "none", leaseId: handback.leaseId, reason: "released" },
    });
  } catch (error) {
    getLogger().error("maintenance takeover release event", error);
  }
}

export async function performComputerUpdate(deps: Deps, updateId: string) {
  const target = await deps.prisma.computerUpdate.findUnique({
    where: { id: updateId },
    select: { computer: { select: { spaceId: true } } },
  });
  if (!target) return;
  // A Space being deleted gets no maintenance; its computers go with it. Its lock comes before
  // the update row, so a claim committing meanwhile is seen.
  const claimed = await deps.prisma.$transaction(async (tx) =>
    !(await spaceTakesWork(tx, target.computer.spaceId))
      ? { count: 0 }
      : tx.computerUpdate.updateMany({
          where: { id: updateId, status: "queued" },
          data: { status: "running" },
        }),
  );
  if (claimed.count !== 1) return; // Never replay a destructive operation on job redelivery.
  const announce = () =>
    deps.events.publishSpaceChange?.(target.computer.spaceId, "computerUpdates");
  await announce();
  const update = await deps.prisma.computerUpdate.findUniqueOrThrow({
    where: { id: updateId },
    include: { computer: true },
  });
  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    void deps.prisma.computerUpdate
      .updateMany({ where: { id: updateId, status: "running" }, data: { updatedAt: new Date() } })
      .then((result) => {
        if (result.count !== 1) controller.abort();
      })
      .catch(() => controller.abort());
  }, 30_000);
  try {
    const bot = await deps.prisma.bot.findFirst({
      where: { id: update.botId, computerId: update.computerId, archivedAt: null },
      select: { userId: true },
    });
    if (!bot) throw new Error("Computer update target is unavailable");
    await replaceComputer(
      deps,
      update.computerId,
      update.action === "recover" ? "recover" : "update",
      {
        operationId: updateId,
        traceId: updateId,
        botId: update.botId,
        spaceId: update.computer.spaceId,
        userId: bot.userId,
        signal: controller.signal,
      },
      "none",
      async (stage) => {
        controller.signal.throwIfAborted();
        const result = await deps.prisma.computerUpdate.updateMany({
          where: { id: updateId, status: "running" },
          data: { stage: update.action === "recover" && stage === "saving" ? "preparing" : stage },
        });
        if (result.count !== 1) throw new Error("Computer update interrupted");
        await announce();
      },
    );
    await finishUpdate(deps.prisma, updateId, update.computerId, "completed");
  } catch (error) {
    if (error instanceof ComputerSpaceDeletingError) {
      // Refused before any teardown: the update waits for the deletion to end, and if it is called
      // off, reconciliation runs it as if it had never started.
      await deps.prisma.computerUpdate.updateMany({
        where: { id: updateId, status: "running" },
        data: { status: "queued" },
      });
    } else {
      // Only the save before teardown leaves the computer running on its machine; the same limit
      // on restoring the stored home after teardown is a failed replacement.
      const keptUnsaved =
        error instanceof WorkspaceTooLargeError &&
        update.computer.providerRef !== null &&
        (await bestEffort(
          "check whether a computer too large to save is still running",
          deps.prisma.computer.findFirst({
            where: {
              id: update.computerId,
              state: "running",
              providerRef: update.computer.providerRef,
            },
            select: { id: true },
          }),
        ))
          ? error
          : undefined;
      const expected =
        error instanceof SandboxAllowanceUsedError || isSandboxProviderOutage(error)
          ? error
          : keptUnsaved;
      // Background operations retry, but this requested maintenance ends as failed below.
      const failedProviderOperation =
        error instanceof SandboxUnavailableError || error instanceof SandboxUnresponsiveError;
      const failureContext = {
        updateId,
        computerId: update.computerId,
        "computer.id": update.computerId,
        "bot.id": update.botId,
        action: update.action,
      };
      if (expected && !failedProviderOperation) {
        getLogger().warn("computer update failed", {
          ...failureContext,
          reason: expected.message,
        });
        if (keptUnsaved)
          await bestEffort(
            "tell the computer's bots it is too large to save",
            announceUnsavedHome(deps, update.computer, keptUnsaved),
          );
      } else if (expected && failedProviderOperation) {
        // Provider causes may contain arbitrary response text that redaction cannot recognize.
        const reason =
          error instanceof SandboxUnavailableError
            ? "provider_unavailable"
            : "provider_unresponsive";
        getLogger().error("computer update failed", {
          ...failureContext,
          reason,
          "error.details": JSON.stringify({ action: update.action, reason }),
          "error.fingerprint": ["computer.update", update.action, reason],
        });
      } else {
        getLogger().error("computer update failed", error, failureContext);
      }
      // Provider errors may contain credentials or private URLs. Expose only the failed stage.
      await finishUpdate(deps.prisma, updateId, update.computerId, "failed");
    }
  } finally {
    clearInterval(heartbeat);
    await announce();
  }
  // A failure before teardown leaves the computer running, so idle sleep resumes either way.
  scheduleComputerSleep(deps.jobs, update.computerId);
}

async function finishUpdate(
  prisma: PrismaClient,
  id: string,
  computerId: string,
  status: "completed" | "failed",
) {
  await prisma.$transaction(async (tx) => {
    const finished = await tx.computerUpdate.updateMany({
      where: { id, status: { in: ["running", "interrupted"] } },
      data: { status },
    });
    if (finished.count !== 1) return;
    await tx.computer.updateMany({
      where: { id: computerId, maintenanceId: id },
      data: { maintenanceId: null },
    });
  });
}

export async function reconcileComputerUpdates(
  deps: Pick<Deps, "prisma" | "jobs"> & {
    events?: Pick<ThreadEvents, "publishSpaceChange">;
  },
) {
  const select = (where: Prisma.ComputerUpdateWhereInput) =>
    deps.prisma.computerUpdate.findMany({
      where,
      take: 100,
      orderBy: { updatedAt: "asc" },
      include: { computer: { select: { spaceId: true } } },
    });
  const changedSpaces = new Set<string>();
  // Republishing leaves a queued row untouched, so a backlog of them would fill every pass.
  // Stalled rows go first so a failing republish cannot keep a computer reserved.
  const updates = [
    ...(await select({
      OR: [
        { status: "running", updatedAt: { lt: new Date(Date.now() - STALE_MS) } },
        { status: "reserving", updatedAt: { lt: new Date(Date.now() - STALE_MS) } },
        { status: "revoking", updatedAt: { lt: new Date(Date.now() - STALE_MS) } },
        { status: "revoked", updatedAt: { lt: new Date(Date.now() - STALE_MS) } },
        { status: "interrupted", updatedAt: { lt: new Date(Date.now() - ABANDONED_MS) } },
      ],
    })),
    ...(await select({ status: "queued" })),
  ];
  try {
    await reconcile(deps, updates, changedSpaces);
  } finally {
    // A later failure must not cost the changes already committed their signal.
    for (const spaceId of changedSpaces)
      await deps.events?.publishSpaceChange?.(spaceId, "computerUpdates");
  }
}

async function reconcile(
  deps: Pick<Deps, "prisma" | "jobs">,
  updates: (Prisma.ComputerUpdateGetPayload<object> & { computer: { spaceId: string } })[],
  changedSpaces: Set<string>,
) {
  for (const update of updates) {
    if (update.status === "queued") {
      await deps.jobs.enqueue({
        name: "computer.update",
        payload: { updateId: update.id },
        replaceKey: `computer.update:${update.id}`,
      });
    } else if (
      update.status === "reserving" ||
      update.status === "revoking" ||
      update.status === "revoked"
    ) {
      const status = update.status;
      await deps.prisma.$transaction(async (tx) => {
        const stale = await tx.computerUpdate.updateMany({
          where: { id: update.id, status, updatedAt: update.updatedAt },
          data: { status: "failed" },
        });
        if (stale.count !== 1) return;
        changedSpaces.add(update.computer.spaceId);
        if (status === "revoked") {
          // The provider release returned. Clear the lease with the holder so a later
          // takeover grants a new lease.
          await clearRevokedTakeover(tx, update.computerId, update.id, update.botId);
          return;
        }
        // The provider release has not returned, so control can still belong to the user.
        const restored = await tx.computer.updateMany({
          where: {
            id: update.computerId,
            maintenanceId: update.id,
            controlHolder: "none",
            controlBotId: update.botId,
            controlLeaseId: { not: null },
          },
          data: { maintenanceId: null, controlHolder: "user" },
        });
        if (restored.count === 1) return;
        await tx.computer.updateMany({
          where: { id: update.computerId, maintenanceId: update.id },
          data: { maintenanceId: null },
        });
      });
    } else if (update.status === "interrupted") {
      const released = await deps.prisma.$transaction(async (tx) => {
        const abandoned = await tx.computerUpdate.updateMany({
          where: { id: update.id, status: "interrupted", updatedAt: update.updatedAt },
          data: { status: "failed" },
        });
        if (abandoned.count !== 1) return false;
        changedSpaces.add(update.computer.spaceId);
        // Only this update can hold a booting or suspending claim under its reservation, and
        // Recover refuses both. Unlike its worker, this cannot tell what the claim started
        // from, so a machine still attached may be running or half destroyed: quarantine it,
        // as after an unconfirmed stop, so no bot uses it until it is replaced. Any other
        // claim ends as an error, as provisionComputer's failure write leaves a boot.
        const reserved = { id: update.computerId, maintenanceId: update.id };
        await tx.computer.updateMany({
          where: { ...reserved, state: "suspending", providerRef: { not: null } },
          data: { state: "quarantined" },
        });
        await tx.computer.updateMany({
          where: { ...reserved, state: { in: ["booting", "suspending"] } },
          data: { state: "error" },
        });
        await tx.computer.updateMany({ where: reserved, data: { maintenanceId: null } });
        return true;
      });
      if (released) scheduleComputerSleep(deps.jobs, update.computerId);
    } else {
      await deps.prisma.$transaction(async (tx) => {
        const stale = await tx.computerUpdate.updateMany({
          where: { id: update.id, status: "running", updatedAt: update.updatedAt },
          data: { status: "interrupted" },
        });
        // A stale heartbeat is not proof that provider calls have stopped. The worker's
        // settled path releases this reservation, or reconciliation does after ABANDONED_MS.
        if (stale.count === 1) changedSpaces.add(update.computer.spaceId);
      });
    }
  }
}
