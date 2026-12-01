import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient, RunLease } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { z } from "zod";
import { claimApprovedEffect, completeExternalEffect } from "../../approvals/approval-effect.js";
import {
  USER_COMPUTER_OBSERVE_TOOL,
  userComputerAppName,
} from "../../computers/host/user-computer-tools.js";
import { hostScreenMethods, hostScreenObservation } from "../../computers/screens/host-screen.js";
import { getDesktopObserveGrant } from "./desktop-observe-grant.js";

export const desktopObserveRequest = z.strictObject({
  computerId: z.string().min(1).max(64),
  ...hostScreenMethods.screenObserve,
});
export type DesktopObserveRequest = z.infer<typeof desktopObserveRequest>;
export type DesktopObserveScope = {
  userId: string;
  spaceId: string;
  runId: string;
  effectId: string;
  lease: RunLease;
  request: DesktopObserveRequest;
};

// Only the durable details produced by screenToolResult (or a confirmed legacy error).
// The live accessibility tree and image never enter the receipt.
const storedObservation = z.union([
  hostScreenObservation.pick({ app: true, title: true }).strict(),
  hostScreenObservation
    .pick({ app: true, title: true })
    .extend({
      ...hostScreenObservation.shape.image.unwrap().pick({ width: true, height: true }).shape,
    })
    .strict(),
  z.strictObject({ error: z.string() }),
]);
const notStarted = {
  outcome: "not_started",
  error: "The selected computer is no longer authorized or the observation expired.",
};

type Tx = Prisma.TransactionClient;

/** Check database time after all row lock waits, including the grant lock. */
async function currentWindow(tx: Tx, runId: string, deadline: Date) {
  const [time] = await tx.$queryRaw<{ leaseLive: boolean; beforeDeadline: boolean }[]>`
    SELECT "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') AS "leaseLive",
           ${deadline}::timestamptz > clock_timestamp() AS "beforeDeadline"
    FROM runs WHERE id = ${runId}
  `;
  return time;
}

export function stageDesktopObserveInvocation(
  prisma: PrismaClient,
  scope: DesktopObserveScope,
  from: "approved" | "intended",
  deadline: Date,
): Promise<string | null> {
  const { userId, spaceId, runId, effectId, request, lease } = scope;
  const parsed = desktopObserveRequest.safeParse(request);
  if (
    !parsed.success ||
    !request.computerId.trim() ||
    !Number.isFinite(deadline.getTime()) ||
    userComputerAppName(request.app) !== request.app ||
    parsed.data.query !== request.query
  ) {
    return Promise.resolve(null);
  }
  return runAsSystem("admit an authorized paired desktop observation", () =>
    prisma.$transaction(async (tx) => {
      const [effect] = await tx.$queryRaw<{ revision: string | null }[]>`
        SELECT e."desktopObserveGrantRevision"::text AS revision FROM external_effects e JOIN runs r
          ON r.id = e."runId" AND r."spaceId" = e."spaceId"
        WHERE e.id = ${effectId} AND e."runId" = ${runId} AND e."spaceId" = ${spaceId}
          AND e.kind = ${USER_COMPUTER_OBSERVE_TOOL} AND e.status = ${from} AND e.result IS NULL
          AND e.request = ${JSON.stringify(request)}::jsonb AND r."userId" = ${userId}
          AND r.status = 'running' AND r."leaseOwner" = ${lease.owner} AND r."leaseFence" = ${lease.fence}
        FOR UPDATE OF e FOR SHARE OF r
      `;
      if (!effect?.revision) return null;
      const epoch = await getDesktopObserveGrant(tx, { userId, deviceId: request.computerId });
      const window = await currentWindow(tx, runId, deadline);
      if (!window?.leaseLive) return null;
      if (epoch !== effect.revision || !window.beforeDeadline) {
        await tx.externalEffect.update({
          where: { id: effectId },
          data: { status: "completed", result: notStarted },
        });
        return null;
      }
      // The normal tool gate explicitly allowed an intended effect (e.g. an existing app approval).
      // Only this exact independently granted observation is promoted, inside the admission transaction.
      if (from === "intended") {
        await tx.externalEffect.update({ where: { id: effectId }, data: { status: "approved" } });
      }
      const id = randomUUID();
      await tx.$executeRaw`
        INSERT INTO device_invocations
          (id, "effectId", "deviceId", "userId", "spaceId", "runId", action, "actionVersion",
           "desktopApp", "desktopQuery", "desktopGrantEpoch", "desktopLeaseOwner", "desktopLeaseFence", deadline)
        VALUES (${id}, ${effectId}, ${request.computerId}, ${userId}, ${spaceId}, ${runId},
          ${USER_COMPUTER_OBSERVE_TOOL}, 1, ${request.app}, ${request.query ?? null}, ${epoch}::uuid, ${lease.owner}, ${lease.fence}, ${deadline})
      `;
      if (!(await claimApprovedEffect(tx, effectId)))
        throw new Error("Observation lost its approved effect");
      return id;
    }),
  );
}

/** The socket dispatch and its reply both have to match the same original effect and grant generation. */
async function withObservation(
  prisma: PrismaClient,
  scope: DesktopObserveScope,
  invocationId: string,
  phase: "queued" | "claimed",
  write: (tx: Tx, received: boolean) => Promise<boolean>,
): Promise<boolean> {
  const { userId, spaceId, runId, effectId, lease, request } = scope;
  return runAsSystem("recheck a bound paired desktop observation", () =>
    prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ epoch: string; deadline: Date; received: boolean }[]>`
        SELECT i."desktopGrantEpoch"::text AS epoch, i.deadline, i."desktopReceivedAt" IS NOT NULL AS received FROM device_invocations i
          JOIN external_effects e ON e.id = i."effectId" AND e."runId" = i."runId"
            AND e."spaceId" = i."spaceId" AND e.kind = i.action
          JOIN runs r ON r.id = i."runId" AND r."spaceId" = i."spaceId" AND r."userId" = i."userId"
        WHERE i.id = ${invocationId} AND i."effectId" = ${effectId} AND i."userId" = ${userId}
          AND i."runId" = ${runId} AND i."spaceId" = ${spaceId} AND i."deviceId" = ${request.computerId}
          AND i."desktopLeaseOwner" = ${lease.owner} AND i."desktopLeaseFence" = ${lease.fence}
          AND i.action = ${USER_COMPUTER_OBSERVE_TOOL} AND i."actionVersion" = 1 AND i.phase = ${phase}
          AND e.status = 'executing' AND e.result IS NULL
          AND device_invocation_matches(i, e) AND e.request = ${JSON.stringify(request)}::jsonb
          AND r.status = 'running' AND r."leaseOwner" = ${lease.owner} AND r."leaseFence" = ${lease.fence}
        FOR UPDATE OF i,e FOR SHARE OF r
      `;
      if (!row) return false;
      const epoch = await getDesktopObserveGrant(tx, { userId, deviceId: request.computerId });
      const window = await currentWindow(tx, runId, row.deadline);
      if (!window?.leaseLive) return false;
      if (row.epoch !== epoch || !window.beforeDeadline) {
        if (phase === "queued") {
          await completeExternalEffect(tx, effectId, "executing", notStarted);
          await tx.deviceInvocation.update({
            where: { id: invocationId },
            data: { phase: "expired" },
          });
        }
        return false;
      }
      return write(tx, row.received);
    }),
  );
}

/** A definitive failure before sending keeps the old Desktop error and cannot become a claimed delivery. */
export function refuseQueuedDesktopObserveInvocation(
  prisma: PrismaClient,
  scope: DesktopObserveScope,
  invocationId: string,
  result: { error: string },
) {
  return withObservation(prisma, scope, invocationId, "queued", async (tx) => {
    await completeExternalEffect(tx, scope.effectId, "executing", { error: result.error });
    await tx.deviceInvocation.update({ where: { id: invocationId }, data: { phase: "expired" } });
    return true;
  });
}

export function claimDesktopObserveInvocation(
  prisma: PrismaClient,
  scope: DesktopObserveScope,
  invocationId: string,
) {
  return withObservation(prisma, scope, invocationId, "queued", async (tx) => {
    await tx.deviceInvocation.update({ where: { id: invocationId }, data: { phase: "claimed" } });
    return true;
  });
}

export function completeDesktopObserveInvocation(
  prisma: PrismaClient,
  scope: DesktopObserveScope,
  invocationId: string,
  storedResult: unknown,
) {
  // The receipt tracks delivery. Its original effect remains the single owner of the outcome.
  const summary = storedObservation.safeParse(storedResult);
  if (!summary.success) return Promise.resolve(false);
  return withObservation(prisma, scope, invocationId, "claimed", async (tx, received) => {
    if (!received && !("error" in summary.data)) return false;
    return completeExternalEffect(tx, scope.effectId, "executing", summary.data);
  });
}

/** A request ID in a socket frame carries no authority. The signed-in, paired target consumes
 * its one delivery under the same device/credential/active-grant locks as the HTTP caller. */
export async function consumeDesktopObserveDelivery(
  tx: Tx,
  target: { deviceId: string; userId: string },
  verifyGrant: () => Promise<string | null>,
  request: { invocationId: string; runId: string; botId: string; app: string; query?: string },
): Promise<boolean> {
  const approved = {
    computerId: target.deviceId,
    app: request.app,
    ...(request.query !== undefined ? { query: request.query } : {}),
  };
  const [row] = await tx.$queryRaw<{ deadline: Date; epoch: string }[]>`
    SELECT i.deadline, i."desktopGrantEpoch"::text AS epoch FROM device_invocations i
      JOIN external_effects e ON e.id = i."effectId" AND e.kind = i.action
        AND e."runId" = i."runId" AND e."spaceId" = i."spaceId"
      JOIN runs r ON r.id = i."runId" AND r."spaceId" = i."spaceId" AND r."userId" = i."userId"
    WHERE i.id = ${request.invocationId} AND i."deviceId" = ${target.deviceId} AND i."userId" = ${target.userId}
      AND i."runId" = ${request.runId} AND r."botId" = ${request.botId} AND r.status = 'running'
      AND r."leaseOwner" = i."desktopLeaseOwner" AND r."leaseFence" = i."desktopLeaseFence"
      AND i.action = ${USER_COMPUTER_OBSERVE_TOOL} AND i."actionVersion" = 1 AND i.phase = 'claimed'
      AND i."desktopReceivedAt" IS NULL AND e.status = 'executing' AND e.result IS NULL
      AND e.request = ${JSON.stringify(approved)}::jsonb AND device_invocation_matches(i,e)
    FOR UPDATE OF i,e FOR SHARE OF r
  `;
  if (!row || (await verifyGrant()) !== row.epoch) return false;
  const window = await currentWindow(tx, request.runId, row.deadline);
  if (!window?.leaseLive || !window.beforeDeadline) return false;
  return (
    (await tx.$executeRaw`UPDATE device_invocations SET "desktopReceivedAt" = clock_timestamp()
    WHERE id = ${request.invocationId} AND "desktopReceivedAt" IS NULL`) === 1
  );
}
