import type {
  BackgroundJobPayloads,
  DevSandboxTemplateTarget,
  JobPublisher,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { devSandboxCleanupJob } from "@rakazo/adapter-kit";
import { DevSandboxSizeSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { recordComputerRunEnd, runAsSystem, withTransactionRetry } from "@rakazo/db";
import { DEV_SANDBOX_PROVISION_TIMEOUT_MS } from "./dev-sandbox-service.js";

const CLEANUP_ATTEMPT_MS = 30_000;
const BUSY_RESCHEDULE_MS = 5 * 60 * 1000;

interface DevSandboxCleanupDeps {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  jobs: JobPublisher;
}

/**
 * Reaps an expired or stuck-provisioning dev sandbox. Rechecks state, expiry, and in-flight
 * operations under a row lock so an active command or template save is never interrupted.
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
            runningSince: Date | null;
            expiresAt: Date;
            updatedAt: Date;
          }>
        >`
          SELECT id, kind, "providerRef", size, "ownConnection", "connectionUserId",
                 state, "activeOperations", "runningSince", "expiresAt", "updatedAt"
          FROM "dev_sandboxes"
          WHERE id = ${sandboxId}
          FOR UPDATE`;
        const row = rows[0];
        if (!row || row.state === "deleted") return { action: "noop" as const };
        if (row.state === "active") {
          if (row.activeOperations > 0) {
            const nextAt = new Date(
              Math.max(row.expiresAt.getTime(), now.getTime() + BUSY_RESCHEDULE_MS),
            );
            await deps.jobs.enqueueIn(tx, devSandboxCleanupJob(row.id, nextAt));
            return { action: "rescheduled" as const };
          }
          if (row.expiresAt > now) {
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
          data: { state: "deleting" },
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
    await runAsSystem("close dev sandbox run", () =>
      recordComputerRunEnd(deps.prisma, { id: row.id, runningSince: row.runningSince }, "idle"),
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
  deps: Pick<DevSandboxCleanupDeps, "sandbox">,
  payload: DevSandboxTemplateTarget,
): Promise<void> {
  if (!deps.sandbox.deleteDevTemplate) return;
  await deps.sandbox.deleteDevTemplate(payload, AbortSignal.timeout(CLEANUP_ATTEMPT_MS));
}
