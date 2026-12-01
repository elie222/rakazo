import type { JobPublisher } from "@rakazo/adapter-kit";
import { deviceInvocationExpiryJob } from "@rakazo/adapter-kit";
import { AndroidAppUsageTodayRequest } from "@rakazo/contracts/android-app-usage-request";
import type { PrismaClient } from "@rakazo/db";
import { JsonColumnMismatchError, readJsonColumn, reportJsonColumnOnce } from "@rakazo/db";
import { z } from "zod";
import { completeExternalEffect, settleUncertainEffect } from "../../approvals/approval-effect.js";
import {
  USER_COMPUTER_ACT_TOOL,
  USER_COMPUTER_OBSERVE_TOOL,
  USER_COMPUTER_SHELL_TOOL,
} from "../../computers/host/user-computer-tools.js";

const boundRequest = AndroidAppUsageTodayRequest.extend({ deviceId: z.string().min(1) });

type LockedInvocation = {
  effectId: string;
  deviceId: string;
  action: string;
  actionVersion: number;
  packageName: string | null;
  hasDesktopDigest: boolean;
  desktopReceived: boolean;
  desktopRequestMatches: boolean;
  deadline: Date;
  phase: "queued" | "claimed";
  effectStatus: "executing" | "uncertain";
  request: unknown;
};

function matchesStoredRequest(row: LockedInvocation): boolean {
  const column = { table: "external_effects", column: "request", id: row.effectId };
  if (row.action === USER_COMPUTER_OBSERVE_TOOL || row.hasDesktopDigest) {
    if (!row.desktopRequestMatches) {
      reportJsonColumnOnce("Device invocation request differs from its receipt", column, {
        reason: "binding_mismatch",
      });
    }
    return row.desktopRequestMatches;
  }
  try {
    const request = readJsonColumn(boundRequest, row.request, column, "reject");
    const matches =
      request.action === row.action &&
      request.version === row.actionVersion &&
      request.deviceId === row.deviceId &&
      request.input.packageName === row.packageName;
    if (!matches) {
      reportJsonColumnOnce("Device invocation request differs from its receipt", column, {
        reason: "binding_mismatch",
      });
    }
    return matches;
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    // A retry cannot repair a stored operation. Leave both records intact.
    reportJsonColumnOnce("Device invocation has an invalid stored request", error.row);
    return false;
  }
}

/**
 * Recovery consumes an existing pair. It never grants a new execution or changes its target.
 */
export async function expireDeviceInvocation(
  deps: { prisma: PrismaClient; jobs: Pick<JobPublisher, "enqueueIn"> },
  tenant: { userId: string; spaceId: string },
  invocationId: string,
): Promise<void> {
  await deps.prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<LockedInvocation[]>`
      SELECT i."effectId", i."deviceId", i.action, i."actionVersion", i."packageName",
             i.deadline, i.phase, e.status AS "effectStatus", e.request,
             i."desktopRequestDigest" IS NOT NULL AS "hasDesktopDigest",
             i."desktopReceivedAt" IS NOT NULL AS "desktopReceived",
             device_invocation_matches(i, e) AS "desktopRequestMatches"
      FROM device_invocations i
      JOIN external_effects e ON e.id = i."effectId" AND e."runId" = i."runId"
        AND e."spaceId" = i."spaceId" AND e.kind = i.action
      JOIN runs r ON r.id = e."runId" AND r."userId" = i."userId" AND r."spaceId" = i."spaceId"
      WHERE i.id = ${invocationId} AND i."spaceId" = ${tenant.spaceId} AND i."userId" = ${tenant.userId}
        AND e.status IN ('executing','uncertain') AND i.phase IN ('queued','claimed')
      FOR UPDATE OF i,e FOR SHARE OF r
    `;
    if (!row) return;
    if (!matchesStoredRequest(row)) return;

    const effectAlreadyUncertain = row.effectStatus === "uncertain";
    // A v1 desktop write must record native receipt before starting. The same row locks
    // serialize that write with this deadline check and the terminal phase transition.
    const needsNativeReceipt =
      row.actionVersion === 1 &&
      row.hasDesktopDigest &&
      (row.action === USER_COMPUTER_ACT_TOOL || row.action === USER_COMPUTER_SHELL_TOOL);
    const mayHaveStarted = row.phase === "claimed" && (!needsNativeReceipt || row.desktopReceived);
    if (!effectAlreadyUncertain) {
      // A waiter can cross the deadline while acquiring either lock.
      const [clock] = await tx.$queryRaw<{ beforeDeadline: boolean }[]>`
        SELECT clock_timestamp() < ${row.deadline}::timestamptz AS "beforeDeadline"
      `;
      if (clock!.beforeDeadline) {
        const jobName =
          row.action === USER_COMPUTER_OBSERVE_TOOL
            ? "device.invocation-expire.v2"
            : row.action === USER_COMPUTER_SHELL_TOOL
              ? "device.invocation-expire.v4"
              : row.hasDesktopDigest
                ? "device.invocation-expire.v3"
                : "device.invocation-expire";
        await deps.jobs.enqueueIn(
          tx,
          deviceInvocationExpiryJob(invocationId, row.deadline, jobName),
        );
        return;
      }
      if (mayHaveStarted) {
        // The effect is locked and was observed executing above, so this CAS must win.
        await settleUncertainEffect(tx, row.effectId, row.action);
      } else if (
        !(await completeExternalEffect(tx, row.effectId, "executing", { outcome: "not_started" }))
      ) {
        throw new Error("Device invocation lost its executing effect");
      }
    }
    // Existing uncertainty is authoritative even for a queued receipt. Do not replace it
    // with "not_started" or rewrite the effect's evidence.
    const settled = await tx.deviceInvocation.updateMany({
      where: { id: invocationId, effectId: row.effectId, phase: row.phase },
      data: { phase: effectAlreadyUncertain || mayHaveStarted ? "uncertain" : "expired" },
    });
    if (settled.count !== 1) throw new Error("Device invocation lost its active phase");
  });
}
