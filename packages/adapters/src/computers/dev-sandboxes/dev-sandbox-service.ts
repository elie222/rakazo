import { randomBytes } from "node:crypto";
import type {
  AdapterContext,
  DevSandboxConnection,
  DevSandboxRef,
  JobPublisher,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import {
  DEV_SANDBOX_IDLE_TTL_SECONDS,
  devSandboxCleanupJob,
  devSandboxCleanupJobKey,
  devSandboxMachineDeleteJob,
  devSandboxTemplateDeleteJob,
  devSandboxTemplateDeleteJobKey,
  machineCleanupJobKey,
  SandboxAllowanceUsedError,
} from "@rakazo/adapter-kit";
import type { DevSandboxSize } from "@rakazo/contracts";
import {
  COMPUTER_ALLOWANCE_USED_ERROR,
  COMPUTER_COMMAND_OUTPUT_MAX_CHARS,
  DevSandboxSizeSchema,
  devSandboxSizesUpTo,
} from "@rakazo/contracts";
import { ClientError, redactSecrets } from "@rakazo/core";
import {
  boundedSandboxCommandTimeoutMs,
  sandboxCommandTimeoutMs,
} from "@rakazo/core/node/sandbox-command";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  allowedComputerSizes,
  COMPUTER_SIZE_PLAN_SELECT,
  recordComputerRunEnd,
  recordComputerRunSeen,
  recordComputerRunStart,
  runAsSystem,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { advisoryLock } from "../../locks/advisory-lock.js";
import { assertComputerTimeLeft, sandboxHourlyPriceMicros } from "../sandbox/sandbox-billing.js";
import { observeShellCommand } from "../sandbox/shell-command-stream.js";

/** Max concurrent provisioning + active + deleting dev sandboxes in one Space. */
export const DEV_SANDBOX_SPACE_CAP = 10;
/** Idle retention before an unused dev sandbox is deleted (72 hours). */
const DEV_SANDBOX_RETENTION_MS = 72 * 60 * 60 * 1000;
/** Provisioning timeout before the backup cleanup job reclaims a stuck row. */
export const DEV_SANDBOX_PROVISION_TIMEOUT_MS = 10 * 60 * 1000;
/** Template save readiness timeout plus margin for orphan-snapshot cleanup. */
const DEV_TEMPLATE_SAVE_CLAIM_MS = 6 * 60 * 1000;
/** Retry delay when an explicit provider delete fails. */
const DELETE_RETRY_MS = 60 * 1000;

const DEV_SANDBOX_TEMPLATE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const TEMPLATE_DESCRIPTION_MAX_CHARS = 300;
const SANDBOX_LABEL_MAX_CHARS = 80;

interface DevSandboxDeps {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  jobs: JobPublisher;
}

interface DevSandboxScope {
  spaceId: string;
  botId: string;
  userId: string;
  threadId?: string | null;
}

export class DevSandboxError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message, "DEV_SANDBOX_ERROR");
  }
}

function sameConnection(
  a: { kind: string; ownConnection: boolean; connectionUserId: string | null },
  b: DevSandboxConnection,
): boolean {
  return (
    a.kind === b.kind &&
    a.ownConnection === b.ownConnection &&
    a.connectionUserId === b.connectionUserId
  );
}

function toDevSandboxRef(row: {
  id: string;
  kind: string;
  providerRef: string;
  size: string;
  ownConnection: boolean;
  connectionUserId: string | null;
}): DevSandboxRef {
  return {
    id: row.id,
    kind: row.kind,
    providerRef: row.providerRef,
    size: DevSandboxSizeSchema.catch("small").parse(row.size),
    ownConnection: row.ownConnection,
    connectionUserId: row.connectionUserId,
  };
}

function generateTemplateProviderRef(): string {
  return `rz-tpl-${randomBytes(8).toString("hex")}`;
}

function isOperationBusy(
  row: { activeOperations: number; busyUntil: Date | null },
  now: Date,
): boolean {
  return row.activeOperations > 0 && row.busyUntil !== null && row.busyUntil > now;
}

async function resolveConnection(
  deps: DevSandboxDeps,
  userId: string,
): Promise<DevSandboxConnection> {
  const connection = await deps.sandbox.resolveDevSandboxConnection?.(userId);
  if (!connection || !deps.sandbox.createDevSandbox || !deps.sandbox.execDevSandbox) {
    throw new DevSandboxError(
      "Ephemeral dev sandboxes are not supported by the active computer provider.",
    );
  }
  return connection;
}

/**
 * Refuses a sandbox whose running stretch has no time left, or, between stretches, one its
 * organization cannot fund a few minutes of.
 */
async function assertAllowanceAvailable(
  deps: DevSandboxDeps,
  scope: { spaceId: string; userId: string },
  sandboxId: string | null,
  connection: DevSandboxConnection,
  size: DevSandboxSize,
): Promise<void> {
  const { spaceId } = scope;
  if (connection.ownConnection) return;
  const sandbox = { ...scope, ...connection, size, ...(sandboxId && { id: sandboxId }) };
  await assertComputerTimeLeft(deps, sandbox).catch((error: unknown) => {
    throw error instanceof SandboxAllowanceUsedError
      ? new DevSandboxError(COMPUTER_ALLOWANCE_USED_ERROR)
      : error;
  });
  const space = await runAsSystem("check dev sandbox size limit", () =>
    deps.prisma.space.findUnique({
      where: { id: spaceId },
      select: { organization: { select: COMPUTER_SIZE_PLAN_SELECT } },
    }),
  );
  const allowedComputer = allowedComputerSizes(space?.organization);
  const allowed = devSandboxSizesUpTo(allowedComputer.at(-1) ?? "standard");
  if (!allowed.includes(size)) {
    throw new DevSandboxError(
      `Size "${size}" is not available on this organization's plan. Allowed sizes: ${allowed.join(", ")}.`,
    );
  }
}

interface LockedSandboxRow {
  id: string;
  spaceId: string;
  botId: string;
  userId: string;
  kind: string;
  providerRef: string | null;
  size: string;
  ownConnection: boolean;
  connectionUserId: string | null;
  state: string;
  activeOperations: number;
  claimGeneration: number;
  busyUntil: Date | null;
  runningSince: Date | null;
  lastUsedAt: Date;
}

// Check the plan before claiming time. The locked read below rechecks ownership
// and the approved provider binding after the organization-wide allowance read.
async function authorizeSandboxOperation(
  deps: DevSandboxDeps,
  scope: DevSandboxScope,
  sandboxId: string,
) {
  const now = new Date();
  const row = await deps.prisma.devSandbox.findFirst({
    where: {
      id: sandboxId,
      spaceId: scope.spaceId,
      botId: scope.botId,
      userId: scope.userId,
      state: "active",
    },
  });
  if (!row?.providerRef)
    throw new DevSandboxError(`Dev sandbox "${sandboxId}" was not found or is not active.`);
  const ref = toDevSandboxRef({ ...row, providerRef: row.providerRef });
  const cutoff = row.lastUsedAt.getTime() + DEV_SANDBOX_IDLE_TTL_SECONDS * 1000;
  // Don't count an expired interval as current usage while waiting for reconciliation.
  if (row.runningSince && !isOperationBusy(row, now) && now.getTime() >= cutoff)
    await recordComputerRunEnd(
      deps.prisma,
      row,
      "idle",
      new Date(Math.max(row.runningSince.getTime(), cutoff)),
    );
  await assertAllowanceAvailable(deps, scope, ref.id, ref, ref.size);
  return ref;
}

/**
 * Atomically locks an active member-owned dev sandbox, claims an expiring operation slot, and
 * determines whether a new metered compute stretch begins (serializing parallel commands).
 */
async function claimSandboxOperation(
  deps: DevSandboxDeps,
  scope: DevSandboxScope,
  approved: DevSandboxRef,
  claimDurationMs: number,
  now = new Date(),
) {
  const sandboxId = approved.id;
  const claimed = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<LockedSandboxRow[]>`
        SELECT id, "spaceId", "botId", "userId", kind, "providerRef", size,
               "ownConnection", "connectionUserId", state, "activeOperations", "claimGeneration",
               "busyUntil", "runningSince", "lastUsedAt"
        FROM "dev_sandboxes"
        WHERE id = ${sandboxId}
          AND "spaceId" = ${scope.spaceId}
          AND "botId" = ${scope.botId}
          AND "userId" = ${scope.userId}
          AND state = 'active'
        FOR UPDATE`;
      const row = rows[0];
      if (
        !row?.providerRef ||
        row.providerRef !== approved.providerRef ||
        !sameConnection(row, approved) ||
        row.size !== approved.size
      ) {
        throw new DevSandboxError(`Dev sandbox "${sandboxId}" was not found or is not active.`);
      }
      const busy = isOperationBusy(row, now);
      const claimGeneration = busy ? row.claimGeneration : row.claimGeneration + 1;
      const claimExpiry = new Date(now.getTime() + claimDurationMs);
      const nextBusyUntil =
        row.busyUntil && row.busyUntil > claimExpiry ? row.busyUntil : claimExpiry;

      const idleCutoff = row.lastUsedAt.getTime() + DEV_SANDBOX_IDLE_TTL_SECONDS * 1000;
      // Match the reconciler: a live command can outlast the idle window.
      const stretchExpired = !row.runningSince || (!busy && now.getTime() >= idleCutoff);
      const previousStretch =
        stretchExpired && row.runningSince
          ? {
              startedAt: row.runningSince,
              endedAt: new Date(
                Math.min(now.getTime(), Math.max(row.runningSince.getTime(), idleCutoff)),
              ),
            }
          : null;
      const runningSince = stretchExpired ? now : row.runningSince!;

      await tx.devSandbox.update({
        where: { id: row.id },
        data: {
          claimGeneration,
          activeOperations: busy ? row.activeOperations + 1 : 1,
          busyUntil: nextBusyUntil,
          runningSince,
          lastUsedAt: now,
        },
      });
      return {
        ref: approved,
        row,
        runningSince,
        claimGeneration,
        claimExpiry,
        previousStretch,
        startedNewStretch: stretchExpired,
      };
    }),
  );
  const { ref, row, runningSince, previousStretch, startedNewStretch } = claimed;
  if (previousStretch) {
    await recordComputerRunEnd(
      deps.prisma,
      { id: row.id, runningSince: previousStretch.startedAt },
      "idle",
      previousStretch.endedAt,
    );
  }
  if (startedNewStretch) {
    await recordComputerRunStart(
      deps.prisma,
      {
        id: row.id,
        spaceId: scope.spaceId,
        userId: row.userId,
        kind: row.kind,
        providerRef: ref.providerRef,
        runningSize: ref.size,
        runningSizeSince: runningSince,
        ownConnection: row.ownConnection,
        hourlyPriceMicros: sandboxHourlyPriceMicros(deps.sandbox, { ...row, size: ref.size }),
      },
      runningSince,
    );
  }

  return claimed;
}

async function releaseSandboxOperation(
  deps: DevSandboxDeps,
  sandboxId: string,
  runningSince: Date,
  claimGeneration: number,
): Promise<void> {
  const finishedAt = new Date();
  const nextExpiresAt = new Date(finishedAt.getTime() + DEV_SANDBOX_RETENTION_MS);
  await bestEffort(
    "dev-sandbox.release_operation",
    (async () => {
      const released = await withTransactionRetry(() =>
        deps.prisma.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<
            Array<{ activeOperations: number; claimGeneration: number }>
          >`
            SELECT "activeOperations", "claimGeneration" FROM "dev_sandboxes" WHERE id = ${sandboxId} FOR UPDATE`;
          const current = rows[0];
          // An expired slot may already belong to another command.
          if (!current?.activeOperations || current.claimGeneration !== claimGeneration) return;
          const remaining = current.activeOperations - 1;
          await tx.devSandbox.update({
            where: { id: sandboxId },
            data: {
              activeOperations: remaining,
              ...(remaining === 0 ? { busyUntil: null } : {}),
              lastUsedAt: finishedAt,
              expiresAt: nextExpiresAt,
            },
          });
          await deps.jobs.enqueueIn(tx, devSandboxCleanupJob(sandboxId, nextExpiresAt));
          return true;
        }),
      );
      if (released) await recordComputerRunSeen(deps.prisma, { id: sandboxId, runningSince });
    })(),
  );
}

export async function createDevSandboxForBot(
  deps: DevSandboxDeps,
  scope: DevSandboxScope,
  input: { name?: string; template?: string; size?: DevSandboxSize },
  context: AdapterContext,
  now = new Date(),
) {
  const connection = await resolveConnection(deps, scope.userId);
  let template: {
    id: string;
    name: string;
    providerRef: string;
    defaultSize: string;
    kind: string;
    ownConnection: boolean;
    connectionUserId: string | null;
  } | null = null;

  if (input.template) {
    const slug = input.template.trim().toLowerCase();
    template = await deps.prisma.devSandboxTemplate.findUnique({
      where: { spaceId_name: { spaceId: scope.spaceId, name: slug } },
      select: {
        id: true,
        name: true,
        providerRef: true,
        defaultSize: true,
        kind: true,
        ownConnection: true,
        connectionUserId: true,
      },
    });
    if (!template) {
      throw new DevSandboxError(`Template "${slug}" was not found in this Space.`);
    }
    if (!sameConnection(template, connection)) {
      throw new DevSandboxError(
        `Template "${slug}" belongs to a different computer provider connection and cannot be used here.`,
      );
    }
  }

  const size =
    input.size ??
    (template ? DevSandboxSizeSchema.catch("small").parse(template.defaultSize) : "small");
  await assertAllowanceAvailable(deps, scope, null, connection, size);

  const label = input.name?.trim().slice(0, SANDBOX_LABEL_MAX_CHARS) || null;
  const expiresAt = new Date(now.getTime() + DEV_SANDBOX_RETENTION_MS);
  const provisionDeadline = new Date(now.getTime() + DEV_SANDBOX_PROVISION_TIMEOUT_MS);

  const reserved = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "spaces" WHERE id = ${scope.spaceId} FOR UPDATE`;
      const activeCount = await tx.devSandbox.count({
        where: {
          spaceId: scope.spaceId,
          state: { in: ["provisioning", "active", "deleting"] },
        },
      });
      if (activeCount >= DEV_SANDBOX_SPACE_CAP) {
        throw new DevSandboxError(
          `This Space already has ${DEV_SANDBOX_SPACE_CAP} active dev sandboxes. Delete one before creating another.`,
        );
      }
      const created = await tx.devSandbox.create({
        data: {
          spaceId: scope.spaceId,
          botId: scope.botId,
          userId: scope.userId,
          threadId: scope.threadId ?? null,
          name: label,
          templateId: template?.id ?? null,
          kind: connection.kind,
          size,
          ownConnection: connection.ownConnection,
          connectionUserId: connection.connectionUserId,
          state: "provisioning",
          lastUsedAt: now,
          expiresAt,
        },
        select: { id: true },
      });
      await deps.jobs.enqueueIn(tx, devSandboxCleanupJob(created.id, provisionDeadline));
      return created;
    }),
  );

  let allocated: Omit<DevSandboxRef, "id">;
  try {
    allocated = await deps.sandbox.createDevSandbox!(
      {
        botId: scope.botId,
        userId: scope.userId,
        connectionUserId: connection.connectionUserId,
        templateRef: template?.providerRef,
        size,
        ttlSeconds: DEV_SANDBOX_IDLE_TTL_SECONDS,
      },
      context,
    );
  } catch (error) {
    await bestEffort(
      "dev-sandbox.release_failed_provision",
      withTransactionRetry(() =>
        deps.prisma.$transaction(async (tx) => {
          await tx.devSandbox.updateMany({
            where: { id: reserved.id, state: "provisioning", providerRef: null },
            data: { state: "deleted" },
          });
          await deps.jobs.cancelIn(tx, devSandboxCleanupJobKey(reserved.id));
        }),
      ),
    );
    throw error;
  }

  const activatedAt = new Date();
  const activeExpiresAt = new Date(activatedAt.getTime() + DEV_SANDBOX_RETENTION_MS);
  try {
    await withTransactionRetry(() =>
      deps.prisma.$transaction(async (tx) => {
        const updated = await tx.devSandbox.updateMany({
          where: { id: reserved.id, state: "provisioning" },
          data: {
            state: "active",
            providerRef: allocated.providerRef,
            size: allocated.size,
            ownConnection: allocated.ownConnection,
            connectionUserId: allocated.connectionUserId,
            runningSince: activatedAt,
            lastUsedAt: activatedAt,
            expiresAt: activeExpiresAt,
          },
        });
        if (updated.count === 0) {
          throw new DevSandboxError("Dev sandbox provisioning was cancelled before completion.");
        }
        await deps.jobs.cancelIn(tx, machineCleanupJobKey(allocated.kind, allocated.providerRef));
        await deps.jobs.enqueueIn(tx, devSandboxCleanupJob(reserved.id, activeExpiresAt));
      }),
    );
  } catch (error) {
    await bestEffort(
      "dev-sandbox.cleanup_unactivated_machine",
      (async () => {
        await deps.sandbox.deleteDevSandbox?.(
          { id: reserved.id, ...allocated },
          AbortSignal.timeout(30_000),
        );
      })(),
    );
    throw error;
  }

  await recordComputerRunStart(
    deps.prisma,
    {
      id: reserved.id,
      spaceId: scope.spaceId,
      userId: scope.userId,
      kind: allocated.kind,
      providerRef: allocated.providerRef,
      runningSize: allocated.size,
      runningSizeSince: activatedAt,
      ownConnection: allocated.ownConnection,
      hourlyPriceMicros: sandboxHourlyPriceMicros(deps.sandbox, allocated),
    },
    activatedAt,
  );

  return {
    sandboxId: reserved.id,
    name: label,
    template: template?.name ?? null,
    size: allocated.size,
    expiresAt: activeExpiresAt.toISOString(),
  };
}

export async function execInDevSandbox(
  deps: DevSandboxDeps,
  scope: DevSandboxScope,
  input: {
    sandboxId: string;
    command: string;
    cwd?: string;
    timeoutSeconds?: number;
  },
  context: AdapterContext,
  secrets: string[] = [],
) {
  if (!deps.sandbox.execDevSandbox) {
    throw new DevSandboxError(
      "Ephemeral dev sandboxes are not supported by the active computer provider.",
    );
  }
  const timeoutMs = input.timeoutSeconds
    ? boundedSandboxCommandTimeoutMs(Math.round(input.timeoutSeconds * 1000))
    : sandboxCommandTimeoutMs();

  const approved = await authorizeSandboxOperation(deps, scope, input.sandboxId);
  const claimed = await claimSandboxOperation(deps, scope, approved, timeoutMs + 60_000);
  const { ref, row, runningSince } = claimed;

  try {
    const observed = await observeShellCommand(
      deps.sandbox.execDevSandbox(
        ref,
        {
          command: input.command,
          cwd: input.cwd,
          timeoutMs,
          ttlSeconds: DEV_SANDBOX_IDLE_TTL_SECONDS,
        },
        context,
      ),
      { secrets },
    );
    const finished = observed.completion ? await observed.completion : observed.result;
    const stdout = redactSecrets(finished.stdout, secrets).slice(
      -COMPUTER_COMMAND_OUTPUT_MAX_CHARS,
    );
    const stderr = redactSecrets(finished.stderr, secrets).slice(
      -COMPUTER_COMMAND_OUTPUT_MAX_CHARS,
    );
    return {
      sandboxId: row.id,
      exitCode: finished.code,
      timedOut: finished.code === 124 && finished.stderr.includes("timed out"),
      stdout,
      stderr,
    };
  } finally {
    await releaseSandboxOperation(deps, row.id, runningSince, claimed.claimGeneration);
  }
}

export async function listDevSandboxes(deps: DevSandboxDeps, scope: DevSandboxScope) {
  const connection = await deps.sandbox.resolveDevSandboxConnection?.(scope.userId);
  const [sandboxes, templates] = await Promise.all([
    deps.prisma.devSandbox.findMany({
      where: {
        spaceId: scope.spaceId,
        botId: scope.botId,
        userId: scope.userId,
        state: { in: ["provisioning", "active"] },
      },
      orderBy: { createdAt: "desc" },
      include: { template: { select: { name: true } } },
    }),
    connection
      ? deps.prisma.devSandboxTemplate.findMany({
          where: {
            spaceId: scope.spaceId,
            kind: connection.kind,
            ownConnection: connection.ownConnection,
            connectionUserId: connection.connectionUserId,
          },
          orderBy: { name: "asc" },
        })
      : [],
  ]);

  return {
    sandboxes: sandboxes.map((s) => ({
      sandboxId: s.id,
      name: s.name,
      template: s.template?.name ?? null,
      size: s.size,
      state: s.state,
      lastUsedAt: s.lastUsedAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
    })),
    templates: templates.map((t) => ({
      name: t.name,
      description: t.description,
      defaultSize: t.defaultSize,
      ownedByThisBot: t.createdByBotId === scope.botId,
      updatedAt: t.updatedAt.toISOString(),
    })),
  };
}

export async function deleteDevSandboxForBot(
  deps: DevSandboxDeps,
  scope: DevSandboxScope,
  sandboxId: string,
  signal: AbortSignal,
  now = new Date(),
) {
  const claimed = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<LockedSandboxRow[]>`
        SELECT id, "spaceId", "botId", "userId", kind, "providerRef", size,
               "ownConnection", "connectionUserId", state, "activeOperations", "claimGeneration",
               "busyUntil", "runningSince", "lastUsedAt"
        FROM "dev_sandboxes"
        WHERE id = ${sandboxId}
          AND "spaceId" = ${scope.spaceId}
          AND "botId" = ${scope.botId}
          AND "userId" = ${scope.userId}
          AND state IN ('provisioning', 'active')
        FOR UPDATE`;
      const row = rows[0];
      if (!row) return null;
      if (isOperationBusy(row, now)) {
        throw new DevSandboxError(
          `Dev sandbox "${sandboxId}" has a command or template save in progress. Wait for it to finish before deleting.`,
        );
      }
      await tx.devSandbox.update({
        where: { id: row.id },
        data: { state: "deleting", activeOperations: 0, busyUntil: null },
      });
      await deps.jobs.enqueueIn(
        tx,
        devSandboxCleanupJob(row.id, new Date(now.getTime() + DELETE_RETRY_MS)),
      );
      return row;
    }),
  );
  if (!claimed) {
    throw new DevSandboxError(`Dev sandbox "${sandboxId}" was not found.`);
  }

  if (claimed.providerRef && deps.sandbox.deleteDevSandbox) {
    await deps.sandbox.deleteDevSandbox(
      toDevSandboxRef({ ...claimed, providerRef: claimed.providerRef }),
      signal,
    );
  }

  const deletedAt = new Date();
  await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      await tx.devSandbox.update({
        where: { id: claimed.id },
        data: { state: "deleted" },
      });
      await deps.jobs.cancelIn(tx, devSandboxCleanupJobKey(claimed.id));
    }),
  );

  if (claimed.runningSince) {
    const endAt = new Date(
      Math.min(
        deletedAt.getTime(),
        Math.max(
          claimed.runningSince.getTime(),
          claimed.lastUsedAt.getTime() + DEV_SANDBOX_IDLE_TTL_SECONDS * 1000,
        ),
      ),
    );
    await recordComputerRunEnd(
      deps.prisma,
      { id: claimed.id, runningSince: claimed.runningSince },
      "deleted",
      endAt,
    );
  }

  return { deleted: true, sandboxId: claimed.id };
}

export async function saveDevSandboxTemplate(
  deps: DevSandboxDeps,
  scope: DevSandboxScope,
  input: {
    sandboxId: string;
    name: string;
    description?: string;
    defaultSize?: DevSandboxSize;
    replace?: boolean;
  },
  context: AdapterContext,
) {
  if (!deps.sandbox.saveDevTemplate) {
    throw new DevSandboxError(
      "Dev sandbox templates are not supported by the active computer provider.",
    );
  }
  const slug = input.name.trim().toLowerCase();
  if (!DEV_SANDBOX_TEMPLATE_NAME_RE.test(slug)) {
    throw new DevSandboxError(
      'Template name must be 1-40 lowercase letters, digits, or hyphens (e.g. "my-repo-dev").',
    );
  }
  const description = input.description?.trim().slice(0, TEMPLATE_DESCRIPTION_MAX_CHARS) || null;

  const approved = await authorizeSandboxOperation(deps, scope, input.sandboxId);
  const existingTemplate = await deps.prisma.devSandboxTemplate.findUnique({
    where: { spaceId_name: { spaceId: scope.spaceId, name: slug } },
  });
  if (existingTemplate) {
    if (!input.replace) {
      throw new DevSandboxError(
        `Template "${slug}" already exists in this Space. Pass replace: true to update it.`,
      );
    }
    if (existingTemplate.createdByBotId !== scope.botId) {
      throw new DevSandboxError(
        `Template "${slug}" is not owned by this bot and cannot be replaced by it.`,
      );
    }
    if (!sameConnection(existingTemplate, approved)) {
      throw new DevSandboxError(
        `Template "${slug}" belongs to a different computer provider connection and cannot be replaced here.`,
      );
    }
  }

  const claimed = await claimSandboxOperation(deps, scope, approved, DEV_TEMPLATE_SAVE_CLAIM_MS);
  const { ref, row, runningSince } = claimed;

  const newProviderRef = generateTemplateProviderRef();
  const newTemplateTarget = {
    kind: ref.kind,
    templateRef: newProviderRef,
    ownConnection: ref.ownConnection,
    connectionUserId: ref.connectionUserId,
  };
  const defaultSize = input.defaultSize ?? "small";

  let replacedTarget: {
    kind: string;
    templateRef: string;
    ownConnection: boolean;
    connectionUserId: string | null;
  } | null = null;

  try {
    // Queue durable cleanup for the candidate snapshot before asking the provider to build it,
    // so an interrupted save or worker crash never leaves an orphaned snapshot behind.
    await deps.jobs.enqueue(devSandboxTemplateDeleteJob(newTemplateTarget, claimed.claimExpiry));

    await deps.sandbox.saveDevTemplate(ref, newProviderRef, context);

    const result = await withTransactionRetry(() =>
      deps.prisma.$transaction(async (tx) => {
        const current = await lockTemplate(tx, scope.spaceId, slug);
        await advisoryLock(tx, "dev-template", newProviderRef);
        // Use the job queue's clock after acquiring the publication lock.
        const [clock] = await tx.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS "now"`;
        if (clock.now >= claimed.claimExpiry) {
          // Cleanup may already have run before the provider finished.
          await deps.jobs.enqueueIn(tx, devSandboxTemplateDeleteJob(newTemplateTarget));
          return "expired" as const;
        }
        if (current?.providerRef !== existingTemplate?.providerRef)
          throw new DevSandboxError(
            `Template "${slug}" changed while saving. Check it before retrying.`,
          );
        if (current) {
          if (current.createdByBotId !== scope.botId) {
            throw new DevSandboxError(
              `Template "${slug}" is not owned by this bot and cannot be replaced by it.`,
            );
          }
          if (!sameConnection(current, ref)) {
            throw new DevSandboxError(
              `Template "${slug}" belongs to a different computer provider connection.`,
            );
          }
          await tx.devSandboxTemplate.update({
            where: { id: current.id },
            data: {
              providerRef: newProviderRef,
              description: description ?? current.description,
              defaultSize,
              createdByBotId: scope.botId,
              createdByUserId: scope.userId,
            },
          });
          const oldTarget = {
            kind: current.kind,
            templateRef: current.providerRef,
            ownConnection: current.ownConnection,
            connectionUserId: current.connectionUserId,
          };
          await deps.jobs.cancelIn(tx, devSandboxTemplateDeleteJobKey(ref.kind, newProviderRef));
          await deps.jobs.enqueueIn(tx, devSandboxTemplateDeleteJob(oldTarget));
          return oldTarget;
        }
        await tx.devSandboxTemplate.create({
          data: {
            spaceId: scope.spaceId,
            createdByBotId: scope.botId,
            createdByUserId: scope.userId,
            name: slug,
            description,
            kind: ref.kind,
            providerRef: newProviderRef,
            ownConnection: ref.ownConnection,
            connectionUserId: ref.connectionUserId,
            defaultSize,
          },
        });
        await deps.jobs.cancelIn(tx, devSandboxTemplateDeleteJobKey(ref.kind, newProviderRef));
        return null;
      }),
    );
    if (result === "expired") throw new DevSandboxError("Template save expired. Try again.");
    replacedTarget = result;
  } finally {
    await releaseSandboxOperation(deps, row.id, runningSince, claimed.claimGeneration);
  }

  if (replacedTarget && deps.sandbox.deleteDevTemplate) {
    await bestEffort(
      "dev-sandbox.delete_replaced_template",
      (async () => {
        await deps.sandbox.deleteDevTemplate!(replacedTarget, AbortSignal.timeout(30_000));
        await deps.jobs.cancel(
          devSandboxTemplateDeleteJobKey(replacedTarget.kind, replacedTarget.templateRef),
        );
      })(),
    );
  }

  return {
    name: slug,
    description,
    defaultSize,
    replaced: Boolean(replacedTarget),
  };
}

async function lockTemplate(tx: Prisma.TransactionClient, spaceId: string, slug: string) {
  const [template] = await tx.$queryRaw<
    Array<{
      id: string;
      createdByBotId: string | null;
      description: string | null;
      kind: string;
      providerRef: string;
      ownConnection: boolean;
      connectionUserId: string | null;
    }>
  >`
    SELECT id, "createdByBotId", description, kind, "providerRef",
           "ownConnection", "connectionUserId"
    FROM "dev_sandbox_templates"
    WHERE "spaceId" = ${spaceId} AND name = ${slug}
    FOR UPDATE`;
  return template;
}

export async function deleteDevSandboxTemplate(
  deps: DevSandboxDeps,
  scope: DevSandboxScope,
  name: string,
  signal: AbortSignal,
) {
  const slug = name.trim().toLowerCase();
  const target = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      const template = await lockTemplate(tx, scope.spaceId, slug);
      if (!template) return null;
      if (template.createdByBotId !== scope.botId) {
        throw new DevSandboxError(
          `Template "${slug}" is not owned by this bot and cannot be deleted by it.`,
        );
      }
      if (template.ownConnection && template.connectionUserId !== scope.userId) {
        throw new DevSandboxError(
          `Template "${slug}" belongs to another member's provider connection and cannot be deleted here.`,
        );
      }
      const deleteTarget = {
        kind: template.kind,
        templateRef: template.providerRef,
        ownConnection: template.ownConnection,
        connectionUserId: template.connectionUserId,
      };
      await tx.devSandboxTemplate.delete({ where: { id: template.id } });
      await deps.jobs.enqueueIn(tx, devSandboxTemplateDeleteJob(deleteTarget));
      return deleteTarget;
    }),
  );
  if (!target) {
    throw new DevSandboxError(`Template "${slug}" was not found in this Space.`);
  }

  if (deps.sandbox.deleteDevTemplate) {
    await bestEffort(
      "dev-sandbox.delete_template_snapshot",
      (async () => {
        await deps.sandbox.deleteDevTemplate!(target, signal);
        await deps.jobs.cancel(devSandboxTemplateDeleteJobKey(target.kind, target.templateRef));
      })(),
    );
  }

  return { deleted: true, name: slug };
}

/**
 * Durably queues provider cleanup for all active dev sandboxes owned by a Bot before it is removed.
 */
export async function queueBotDevSandboxCleanup(
  tx: Prisma.TransactionClient,
  jobs: Pick<JobPublisher, "enqueueIn" | "cancelIn">,
  botId: string,
): Promise<void> {
  const sandboxes =
    (await tx.devSandbox?.findMany({
      where: { botId, state: { not: "deleted" } },
      select: {
        id: true,
        kind: true,
        providerRef: true,
        ownConnection: true,
        connectionUserId: true,
      },
    })) ?? [];
  for (const sandbox of sandboxes) {
    await jobs.cancelIn(tx, devSandboxCleanupJobKey(sandbox.id));
    if (sandbox.providerRef) {
      await jobs.enqueueIn(
        tx,
        devSandboxMachineDeleteJob({
          kind: sandbox.kind,
          providerRef: sandbox.providerRef,
          ownConnection: sandbox.ownConnection,
          connectionUserId: sandbox.connectionUserId,
        }),
      );
    }
  }
}
