import type {
  BackgroundJobPayloads,
  DevSandboxTemplateTarget,
  JobPublisher,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { DEV_SANDBOX_IDLE_TTL_SECONDS, devSandboxCleanupJob } from "@rakazo/adapter-kit";
import { DevSandboxSizeSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { recordComputerRunEnd, runAsSystem, withTransactionRetry } from "@rakazo/db";
import { advisoryLock } from "../../locks/advisory-lock.js";
import { DEV_SANDBOX_PROVISION_TIMEOUT_MS } from "./dev-sandbox-service.js";

const CLEANUP_ATTEMPT_MS = 30_000;
const BUSY_RESCHEDULE_MS = 5 * 60 * 1000;

interface DevSandboxCleanupDeps {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  jobs: JobPublisher;
}

/**
 * Reaps an expired, failed-delete, or stuck-provisioning dev sandbox. Rechecks state, expiry,
 * and unexpired in-flight operations under a row lock so active commands are never interrupted,
 * while crashed workers' abandoned claims expire and are reclaimed.
 */
export async function cleanupDevSandbox(
  deps: DevSandboxCleanupDeps,
  sandboxId: string,
  now = new Date(),
): Promise<void> {
  const decision = await runAsSystem("recheck dev sandbox expiry", () =>
    withTransactionRetry(() =>
      deps.prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            kind: string;
            providerRef: string | null;
            size: string;
            ownConnection: boolean;
            connectionUserId: string | null;
            state: string;
            activeOperations: number;
            busyUntil: Date | null;
            runningSince: Date | null;
            lastUsedAt: Date;
            expiresAt: Date;
            updatedAt: Date;
          }>
        >`
          SELECT id, kind, "providerRef", size, "ownConnection", "connectionUserId",
                 state, "activeOperations", "busyUntil", "runningSince", "lastUsedAt", "expiresAt", "updatedAt"
          FROM "dev_sandboxes"
          WHERE id = ${sandboxId}
          FOR UPDATE`;
        const row = rows[0];
        if (!row || row.state === "deleted") return { action: "noop" as const };
        const hasLiveOp = row.activeOperations > 0 && row.busyUntil !== null && row.busyUntil > now;
        if (row.state === "active") {
          if (hasLiveOp) {
            const nextAt = new Date(
              Math.max(
                row.expiresAt.getTime(),
                row.busyUntil!.getTime(),
                now.getTime() + BUSY_RESCHEDULE_MS,
              ),
            );
            await deps.jobs.enqueueIn(tx, devSandboxCleanupJob(row.id, nextAt));
            return { action: "rescheduled" as const };
          }
          if (row.expiresAt > now) {
            if (row.activeOperations > 0) {
              await tx.devSandbox.update({
                where: { id: row.id },
                data: { activeOperations: 0, busyUntil: null },
              });
            }
            await deps.jobs.enqueueIn(tx, devSandboxCleanupJob(row.id, row.expiresAt));
            return { action: "rescheduled" as const };
          }
        }
        if (row.state === "provisioning") {
          const deadline = new Date(row.updatedAt.getTime() + DEV_SANDBOX_PROVISION_TIMEOUT_MS);
          if (deadline > now) {
            await deps.jobs.enqueueIn(tx, devSandboxCleanupJob(row.id, deadline));
            return { action: "rescheduled" as const };
          }
        }
        await tx.devSandbox.update({
          where: { id: row.id },
          data: { state: "deleting", activeOperations: 0, busyUntil: null },
        });
        return { action: "delete" as const, row };
      }),
    ),
  );

  if (decision.action !== "delete") return;
  const { row } = decision;

  if (row.providerRef && deps.sandbox.deleteDevSandbox) {
    await deps.sandbox.deleteDevSandbox(
      {
        id: row.id,
        kind: row.kind,
        providerRef: row.providerRef,
        size: DevSandboxSizeSchema.catch("small").parse(row.size),
        ownConnection: row.ownConnection,
        connectionUserId: row.connectionUserId,
      },
      AbortSignal.timeout(CLEANUP_ATTEMPT_MS),
    );
  }

  await runAsSystem("mark dev sandbox deleted", () =>
    deps.prisma.devSandbox.updateMany({
      where: { id: row.id, state: "deleting" },
      data: { state: "deleted" },
    }),
  );

  if (row.runningSince) {
    const idleEnd = new Date(
      Math.min(
        now.getTime(),
        Math.max(
          row.runningSince.getTime(),
          row.lastUsedAt.getTime() + DEV_SANDBOX_IDLE_TTL_SECONDS * 1000,
        ),
      ),
    );
    await runAsSystem("close dev sandbox run", () =>
      recordComputerRunEnd(
        deps.prisma,
        { id: row.id, runningSince: row.runningSince },
        "idle",
        idleEnd,
      ),
    );
  }
}

export async function deleteDevSandboxMachine(
  deps: Pick<DevSandboxCleanupDeps, "sandbox">,
  payload: BackgroundJobPayloads["dev-sandbox.machine-delete"],
): Promise<void> {
  if (!deps.sandbox.deleteDevSandbox) return;
  await deps.sandbox.deleteDevSandbox(
    {
      id: payload.providerRef,
      kind: payload.kind,
      providerRef: payload.providerRef,
      size: "small",
      ownConnection: payload.ownConnection,
      connectionUserId: payload.connectionUserId,
    },
    AbortSignal.timeout(CLEANUP_ATTEMPT_MS),
  );
}

export async function deleteDevSandboxTemplateSnapshot(
  deps: Pick<DevSandboxCleanupDeps, "sandbox" | "prisma">,
  payload: DevSandboxTemplateTarget,
): Promise<void> {
  if (!deps.sandbox.deleteDevTemplate) return;
  // A job already claimed by a worker can survive cancellation at publication.
  const published = await runAsSystem("check dev template snapshot ownership", () =>
    deps.prisma.$transaction(async (tx) => {
      await advisoryLock(tx, "dev-template", payload.templateRef);
      return tx.devSandboxTemplate.findUnique({
        where: { kind_providerRef: { kind: payload.kind, providerRef: payload.templateRef } },
        select: { id: true },
      });
    }),
  );
  if (published) return;
  await deps.sandbox.deleteDevTemplate(payload, AbortSignal.timeout(CLEANUP_ATTEMPT_MS));
}
