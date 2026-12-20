import type { JobPublisher } from "@rakazo/adapter-kit";
import { deviceInvocationExpiryJob, deviceInvocationExpiryJobKey } from "@rakazo/adapter-kit";
import type { DeviceActionId, DeviceWork } from "@rakazo/contracts";
import {
  APP_USAGE_TODAY,
  AppUsageAccess,
  DEVICE_INVOCATION_WINDOW_MS,
  DeviceActionId as DeviceActionIds,
  DeviceActions,
  PAIRED_DEVICE_KIND,
} from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient, RunLease, ThreadEvents } from "@rakazo/db";
import {
  assertRunCanWriteHistory,
  JsonColumnMismatchError,
  Prisma,
  readJsonColumn,
  reportJsonColumnOnce,
  runAsSystem,
  TransactionConflictError,
} from "@rakazo/db";
import { completeExternalEffect } from "../../approvals/approval-effect.js";
import type { PairedPhone } from "../registry/paired-phones.js";
import {
  deviceToolResult,
  NO_ANSWER,
  NOT_STARTED,
  PHONE_UNAVAILABLE,
} from "./device-results.prompt.js";

/** The backup job fires this long after the deadline, so the waiting run settles first. */
const EXPIRY_MARGIN_MS = 30_000;
const MAX_CLAIMED = 8;

/** Every paired phone of a user follows this scope; its signal names no work. */
export const deviceWorkScope = (userId: string) => `device-work:${userId}`;
/** The run waiting on one invocation follows this scope. */
export const invocationScope = (invocationId: string) => `device-invocation:${invocationId}`;

type Events = Pick<ThreadEvents, "publishSpaceChange" | "followSpaceChanges">;
export type DeviceInvocationDeps = {
  prisma: PrismaClient;
  jobs: Pick<JobPublisher, "enqueueIn" | "cancelIn">;
  events: Events;
};

type Waiting = { id: string; effectId: string; deadline: Date };

async function settledResult(prisma: PrismaClient, effectId: string): Promise<unknown> {
  const effect = await prisma.externalEffect.findUnique({
    where: { id: effectId },
    select: { status: true, result: true },
  });
  if (!effect) return PHONE_UNAVAILABLE;
  return effect.status === "executing" ? undefined : (effect.result ?? PHONE_UNAVAILABLE);
}

/**
 * Sends one action to a paired phone for a run that claimed its effect, and waits for the answer.
 * The device result and the expiry both settle the effect themselves, so a restarted run finds
 * the outcome there. The phone must still be paired and granted when the invocation is recorded.
 */
export async function invokeDevice<A extends DeviceActionId>(
  deps: DeviceInvocationDeps,
  run: { id: string; userId: string; spaceId: string },
  lease: RunLease,
  effectId: string,
  request: { deviceId: string; action: A; input: unknown },
  parent: AbortSignal,
): Promise<unknown> {
  const { publishSpaceChange, followSpaceChanges } = deps.events;
  const input = DeviceActions[request.action].input.safeParse(request.input);
  const invocation =
    publishSpaceChange && followSpaceChanges && input.success
      ? await deps.prisma.$transaction(async (tx) => {
          await assertRunCanWriteHistory(tx, run.id, { lease });
          const existing = await tx.deviceInvocation.findUnique({
            where: { effectId },
            select: { id: true, effectId: true, deadline: true },
          });
          if (existing) return existing;
          // A revoke must either see this invocation or remove the grant before we can queue it.
          const [phone] = await tx.$queryRaw<{ id: string }[]>`
            SELECT d.id FROM user_devices d JOIN device_grants g ON g."deviceId" = d.id
            WHERE g."deviceId" = ${request.deviceId} AND g.action = ${request.action}
              AND d."userId" = ${run.userId} AND d.kind = ${PAIRED_DEVICE_KIND.mobile}
              AND d."revokedAt" IS NULL
            FOR SHARE OF d, g`;
          if (!phone) return null;
          const created = await tx.deviceInvocation.create({
            data: {
              effectId,
              deviceId: phone.id,
              userId: run.userId,
              spaceId: run.spaceId,
              runId: run.id,
              action: request.action,
              actionVersion: DeviceActions[request.action].version,
              input: input.data as Prisma.InputJsonValue,
              deadline: new Date(Date.now() + DEVICE_INVOCATION_WINDOW_MS),
              phase: "queued",
            },
            select: { id: true, effectId: true, deadline: true },
          });
          await deps.jobs.enqueueIn(
            tx,
            deviceInvocationExpiryJob(
              created.id,
              new Date(created.deadline.getTime() + EXPIRY_MARGIN_MS),
            ),
          );
          return created;
        })
      : null;
  if (!invocation) {
    await completeExternalEffect(deps.prisma, effectId, "executing", PHONE_UNAVAILABLE);
    return (await settledResult(deps.prisma, effectId)) ?? PHONE_UNAVAILABLE;
  }
  await publishSpaceChange!(deviceWorkScope(run.userId), "deviceWork");
  return awaitDeviceInvocation(deps, invocation, parent);
}

/** A restarted run waits on the invocation its effect already started, never a new one. */
export async function resumeDeviceInvocation(
  deps: DeviceInvocationDeps,
  effectId: string,
  parent: AbortSignal,
): Promise<unknown> {
  const invocation = await deps.prisma.deviceInvocation.findUnique({
    where: { effectId },
    select: { id: true, effectId: true, deadline: true },
  });
  return invocation ? awaitDeviceInvocation(deps, invocation, parent) : undefined;
}

async function awaitDeviceInvocation(
  deps: DeviceInvocationDeps,
  invocation: Waiting,
  parent: AbortSignal,
): Promise<unknown> {
  const remaining = invocation.deadline.getTime() - Date.now();
  const follow = deps.events.followSpaceChanges;
  if (remaining > 0 && follow) {
    const signal = deadlineSignal(remaining, parent);
    try {
      // The subscription signals once after attaching, so an answer before then is read too.
      for await (const change of follow(invocationScope(invocation.id), signal)) {
        if (change !== "deviceWork") continue;
        const result = await settledResult(deps.prisma, invocation.effectId);
        if (result !== undefined) return result;
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    parent.throwIfAborted();
  }
  return (
    (await settledResult(deps.prisma, invocation.effectId)) ??
    expireDeviceInvocation(deps, invocation.id, { cancelBackup: true })
  );
}

type Unanswered = { id: string; effectId: string; phase: string };

/** The caller holds the invocation lock. Only a claim leaves execution uncertain. */
async function settleUnanswered(
  tx: Prisma.TransactionClient,
  row: Unanswered,
  result: unknown,
  jobs?: Pick<JobPublisher, "cancelIn">,
) {
  await tx.deviceInvocation.update({
    where: { id: row.id },
    data: { phase: row.phase === "claimed" ? "uncertain" : "expired" },
  });
  const completed = await completeExternalEffect(tx, row.effectId, "executing", result);
  if (jobs) await jobs.cancelIn(tx, deviceInvocationExpiryJobKey(row.id));
  return completed;
}

/** Claim and submit lock the invocation before its grant, including on the previous server. */
export function lockPhoneWork(
  tx: Prisma.TransactionClient,
  deviceId: string,
  action: DeviceActionId,
) {
  return tx.$queryRaw<Unanswered[]>`
    SELECT id, "effectId", phase FROM device_invocations
    WHERE "deviceId" = ${deviceId} AND action = ${action} AND phase IN ('queued', 'claimed')
    ORDER BY deadline, id FOR UPDATE`;
}

export async function endPreviousPhoneWork(
  tx: Prisma.TransactionClient,
  jobs: Pick<JobPublisher, "cancelIn">,
  deviceId: string,
  action: DeviceActionId,
  rows: Unanswered[],
) {
  // An insert can finish while the grant change waits. Never lock that new invocation
  // under the grant lock, since a phone may hold it while waiting for this grant.
  const pending = await tx.deviceInvocation.count({
    where: { deviceId, action, phase: { in: ["queued", "claimed"] } },
  });
  if (pending !== rows.length) throw new TransactionConflictError("Phone work changed. Try again.");
  for (const row of rows) await settleUnanswered(tx, row, PHONE_UNAVAILABLE, jobs);
  return rows.map((row) => row.id);
}

/**
 * Settles an invocation nobody answered: one the phone never claimed did not start, one it claimed
 * may have. Never sends it again. Returns what the run sees.
 */
export async function expireDeviceInvocation(
  deps: DeviceInvocationDeps,
  invocationId: string,
  options: { cancelBackup: boolean },
): Promise<unknown> {
  const settled = await deps.prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<Unanswered[]>`
      SELECT id, "effectId", phase FROM device_invocations WHERE id = ${invocationId} FOR UPDATE`;
    if (!row) return { result: PHONE_UNAVAILABLE, changed: false };
    if (row.phase !== "queued" && row.phase !== "claimed")
      return { result: undefined, effectId: row.effectId, changed: false };
    const result = row.phase === "claimed" ? NO_ANSWER : NOT_STARTED;
    const completed = await settleUnanswered(
      tx,
      row,
      result,
      options.cancelBackup ? deps.jobs : undefined,
    );
    return { result: completed ? result : undefined, effectId: row.effectId, changed: true };
  });
  if (settled.changed)
    await deps.events.publishSpaceChange?.(invocationScope(invocationId), "deviceWork");
  if (settled.result !== undefined || !settled.effectId) return settled.result;
  return (await settledResult(deps.prisma, settled.effectId)) ?? PHONE_UNAVAILABLE;
}

/** When the backup job should settle this invocation, or null once there is nothing to settle. */
export async function deviceInvocationDue(prisma: PrismaClient, invocationId: string) {
  const row = await prisma.deviceInvocation.findUnique({
    where: { id: invocationId },
    select: { phase: true, deadline: true },
  });
  return row && (row.phase === "queued" || row.phase === "claimed") ? row.deadline : null;
}

/** The phone is still paired under the sign-in that authenticated it, checked under a row lock. */
const livePhone = (phone: PairedPhone) =>
  Prisma.sql`d."revokedAt" IS NULL AND d.kind = ${PAIRED_DEVICE_KIND.mobile} AND d."sessionId" = ${phone.sessionId}`;

/** The database clock once the rows are locked; `now()` is fixed at the transaction's start. */
async function lockedAt(tx: Prisma.TransactionClient): Promise<Date> {
  const [row] = await tx.$queryRaw<
    { at: Date }[]
  >`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS at`;
  return row!.at;
}

type Queued = {
  id: string;
  action: string;
  actionVersion: number;
  input: unknown;
  deadline: Date;
};

/**
 * Claims the phone's waiting work and returns the commands: the phone learns what to do only
 * from a claim. Lock invocations first, as on submit and when changing a grant.
 */
export async function claimDeviceWork(
  prisma: PrismaClient,
  phone: PairedPhone,
): Promise<DeviceWork[]> {
  return runAsSystem("claim a paired phone's work", () =>
    prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Queued[]>`
        SELECT i.id, i.action, i."actionVersion", i.input, i.deadline
        FROM device_invocations i
        JOIN device_grants g ON g."deviceId" = i."deviceId" AND g.action = i.action
        JOIN user_devices d ON d.id = i."deviceId"
        WHERE i."deviceId" = ${phone.id} AND i.phase = 'queued'
          AND i.deadline > (now() AT TIME ZONE 'UTC')
          AND ${livePhone(phone)}
        ORDER BY i.deadline
        LIMIT ${MAX_CLAIMED}
        FOR UPDATE OF i SKIP LOCKED
        FOR SHARE OF d, g`;
      const locked = await lockedAt(tx);
      const work = rows.flatMap((row): DeviceWork[] => {
        if (row.deadline <= locked) return [];
        const action = DeviceActionIds.safeParse(row.action);
        if (!action.success || DeviceActions[action.data].version !== row.actionVersion) return [];
        try {
          const input = readJsonColumn(
            DeviceActions[action.data].input,
            row.input,
            { table: "device_invocations", column: "input", id: row.id },
            "reject",
          );
          return [
            {
              invocationId: row.id,
              action: action.data,
              actionVersion: row.actionVersion,
              input,
              deadline: row.deadline.toISOString(),
            },
          ];
        } catch (error) {
          if (!(error instanceof JsonColumnMismatchError)) throw error;
          reportJsonColumnOnce("Invalid device invocation input", error.row);
          return [];
        }
      });
      if (work.length)
        await tx.deviceInvocation.updateMany({
          where: { id: { in: work.map((item) => item.invocationId) }, phase: "queued" },
          data: { phase: "claimed" },
        });
      return work;
    }),
  );
}

/**
 * Accepts the phone's answer to work it claimed, checked against the exact action version, and
 * settles the run's effect with it. A repeated or late answer changes nothing.
 */
export async function submitDeviceResult(
  deps: DeviceInvocationDeps,
  phone: PairedPhone,
  invocationId: string,
  raw: unknown,
  rawAccess?: unknown,
): Promise<boolean> {
  const access =
    rawAccess !== undefined && phone.platform === "android"
      ? AppUsageAccess.safeParse(rawAccess).data
      : undefined;
  // Two replies on one phone must not both take a shared lock and try to upgrade it.
  const locks = access
    ? Prisma.sql`FOR NO KEY UPDATE OF d FOR SHARE OF g`
    : Prisma.sql`FOR SHARE OF d, g`;
  const accepted = await runAsSystem("accept a paired phone's result", () =>
    deps.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<
        {
          effectId: string;
          action: string;
          actionVersion: number;
          phase: string;
          deadline: Date;
          claimedAt: Date;
        }[]
      >`
        SELECT i."effectId", i.action, i."actionVersion", i.phase, i.deadline, i."updatedAt" AS "claimedAt"
        FROM device_invocations i
        JOIN device_grants g ON g."deviceId" = i."deviceId" AND g.action = i.action
        JOIN user_devices d ON d.id = i."deviceId"
        WHERE i.id = ${invocationId} AND i."deviceId" = ${phone.id} AND ${livePhone(phone)}
        FOR UPDATE OF i ${locks}`;
      if (row?.phase !== "claimed") return false;
      const now = await lockedAt(tx);
      if (row.deadline <= now) return false;
      const action = DeviceActionIds.safeParse(row.action);
      if (!action.success || DeviceActions[action.data].version !== row.actionVersion) return false;
      const result = DeviceActions[action.data].result.safeParse(raw);
      if (!result.success) return false;
      if (
        !(await completeExternalEffect(
          tx,
          row.effectId,
          "executing",
          deviceToolResult(action.data, result.data),
        ))
      )
        return false;
      await tx.deviceInvocation.update({
        where: { id: invocationId },
        data: {
          phase: result.data.status === "ok" ? "succeeded" : "failed",
          result: result.data as Prisma.InputJsonValue,
        },
      });
      // Claim is the last update to a pending usage invocation. Clock skew may cost
      // an observation, never the answer. Do not wait on session changes for optional data.
      const sampledAt = access && Date.parse(access.observedAt);
      if (
        access &&
        action.data === APP_USAGE_TODAY &&
        row.actionVersion === 1 &&
        result.data.status === (access.allowed ? "ok" : "permission_required") &&
        sampledAt !== undefined &&
        sampledAt >= row.claimedAt.getTime() &&
        sampledAt <= now.getTime()
      ) {
        const at = Prisma.sql`(${access.observedAt}::timestamptz AT TIME ZONE 'UTC')`;
        await tx.$executeRaw`
          UPDATE user_devices d SET
            "appUsageAccessAllowed" = ${access.allowed}, "appUsageAccessObservedAt" = ${at}
          WHERE d.id = ${phone.id} AND d."userId" = ${phone.userId} AND d.platform = 'android'
            AND (d."appUsageAccessObservedAt" IS NULL OR d."appUsageAccessObservedAt" < ${at})
            AND EXISTS (
              SELECT 1 FROM "session" s JOIN "user" u ON u.id = s."userId"
              WHERE s.id = d."sessionId" AND s."userId" = d."userId"
                AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
                AND u."deactivatedAt" IS NULL AND NOT u."accountTeardownStarted"
              FOR SHARE OF s, u SKIP LOCKED
            )`;
      }
      await deps.jobs.cancelIn(tx, deviceInvocationExpiryJobKey(invocationId));
      return true;
    }),
  );
  if (accepted) await deps.events.publishSpaceChange?.(invocationScope(invocationId), "deviceWork");
  return accepted;
}
