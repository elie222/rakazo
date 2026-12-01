import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isApprovalAskBlock } from "@rakazo/core";
import type { Prisma, PrismaClient, RunLease } from "@rakazo/db";
import { runAsSystem, storedMessageBlocks } from "@rakazo/db";
import { z } from "zod";
import { claimApprovedEffect, completeExternalEffect } from "../../approvals/approval-effect.js";
import { hostApprovedShell } from "../../computers/host/host-computer-protocol.js";
import {
  USER_COMPUTER_ACT_TOOL,
  USER_COMPUTER_OBSERVE_TOOL,
  USER_COMPUTER_SHELL_TOOL,
  userComputerAppName,
} from "../../computers/host/user-computer-tools.js";
import { SHELL_STILL_RUNNING_NOTICE } from "../../computers/sandbox/shell-command-stream.js";
import { hostScreenMethods, hostScreenObservation } from "../../computers/screens/host-screen.js";
import type { DesktopAction } from "./desktop-observe-grant.js";
import { getDesktopGrant } from "./desktop-observe-grant.js";

export const desktopObserveRequest = z.strictObject({
  computerId: z.string().min(1).max(64),
  ...hostScreenMethods.screenObserve,
});
export type DesktopObserveRequest = z.infer<typeof desktopObserveRequest>;
export const desktopActRequest = z.strictObject({
  computerId: desktopObserveRequest.shape.computerId,
  ...hostScreenMethods.screenAct,
});
export type DesktopActRequest = z.infer<typeof desktopActRequest>;
export const desktopShellRequest = hostApprovedShell
  .extend({ computerId: desktopObserveRequest.shape.computerId })
  .strict();
export type DesktopShellRequest = z.infer<typeof desktopShellRequest>;
export type DesktopInvocationRequest =
  | DesktopObserveRequest
  | DesktopActRequest
  | DesktopShellRequest;
export type DesktopInvocationScope = {
  userId: string;
  spaceId: string;
  runId: string;
  effectId: string;
  lease: RunLease;
  request: DesktopInvocationRequest;
};
export type DesktopObserveScope = DesktopInvocationScope & { request: DesktopObserveRequest };

function actionFor(request: DesktopInvocationRequest) {
  if ("command" in request) return USER_COMPUTER_SHELL_TOOL;
  return "actions" in request ? USER_COMPUTER_ACT_TOOL : USER_COMPUTER_OBSERVE_TOOL;
}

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
const storedShellOutput = { stdout: z.string(), stderr: z.string() };
const storedShellResult = z.union([
  z.strictObject({ ...storedShellOutput, code: z.number().int() }),
  z.strictObject({
    ...storedShellOutput,
    code: z.null(),
    running: z.literal(true),
    notice: z.literal(SHELL_STILL_RUNNING_NOTICE),
  }),
  z.strictObject({ error: z.string() }),
]);

const notStarted = (action: DesktopAction) => ({
  outcome: "not_started",
  error:
    action === USER_COMPUTER_OBSERVE_TOOL
      ? "The selected computer is no longer authorized or the observation expired."
      : "The selected computer is no longer authorized or the action expired.",
});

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

export function stageDesktopInvocation(
  prisma: PrismaClient,
  scope: DesktopInvocationScope,
  from: "approved" | "intended",
  deadline: Date,
): Promise<string | null> {
  const { userId, spaceId, runId, effectId, request, lease } = scope;
  const action = actionFor(request);
  const parsed = (
    "command" in request
      ? desktopShellRequest
      : "actions" in request
        ? desktopActRequest
        : desktopObserveRequest
  ).safeParse(request);
  if (
    (action !== USER_COMPUTER_OBSERVE_TOOL && from !== "approved") ||
    !parsed.success ||
    !request.computerId.trim() ||
    !Number.isFinite(deadline.getTime()) ||
    ("app" in request && userComputerAppName(request.app) !== request.app) ||
    !isDeepStrictEqual(parsed.data, request)
  ) {
    return Promise.resolve(null);
  }
  return runAsSystem("admit an authorized paired desktop action", () =>
    prisma.$transaction(async (tx) => {
      const [effect] = await tx.$queryRaw<
        { revision: string | null; approvalMessageId: string | null }[]
      >`
        SELECT COALESCE(e."desktopObserveGrantRevision", e."desktopActionGrantRevision")::text AS revision,
          e."desktopApprovalMessageId" AS "approvalMessageId" FROM external_effects e JOIN runs r
          ON r.id = e."runId" AND r."spaceId" = e."spaceId"
        WHERE e.id = ${effectId} AND e."runId" = ${runId} AND e."spaceId" = ${spaceId}
          AND e.kind = ${action} AND e.status = ${from} AND e.result IS NULL
          AND (e."desktopActionGrantRevision" IS NULL OR desktop_owner_approved_action(r,e))
          AND e.request = ${JSON.stringify(request)}::jsonb AND r."userId" = ${userId}
          AND r.status = 'running' AND r."leaseOwner" = ${lease.owner} AND r."leaseFence" = ${lease.fence}
        FOR UPDATE OF e FOR SHARE OF r
      `;
      if (!effect?.revision) return null;
      if (action !== USER_COMPUTER_OBSERVE_TOOL) {
        if (!effect.approvalMessageId) return null;
        // IDs and answers in the card are encrypted, so verify its contents through the
        // normal message reader before admitting the write for this exact effect.
        const card = await tx.message.findUnique({
          where: { id: effect.approvalMessageId },
          select: { id: true, blocks: true },
        });
        if (
          !card ||
          !storedMessageBlocks(card).some(
            (block) =>
              block.kind === "ask" &&
              isApprovalAskBlock(block) &&
              block.approvalEffectId === effectId &&
              block.status === "answered" &&
              block.answer === "allow",
          )
        )
          return null;
      }
      const epoch = await getDesktopGrant(
        tx,
        { userId, deviceId: request.computerId },
        undefined,
        action,
      );
      const window = await currentWindow(tx, runId, deadline);
      if (!window?.leaseLive) return null;
      if (epoch !== effect.revision || !window.beforeDeadline) {
        await tx.externalEffect.update({
          where: { id: effectId },
          data: { status: "completed", result: notStarted(action) },
        });
        return null;
      }
      // The normal tool gate explicitly allowed an intended effect (e.g. an existing app approval).
      // Only an observation can use a standing approval here.
      if (from === "intended") {
        await tx.externalEffect.update({ where: { id: effectId }, data: { status: "approved" } });
      }
      const id = randomUUID();
      await tx.$executeRaw`
        INSERT INTO device_invocations
          (id, "effectId", "deviceId", "userId", "spaceId", "runId", action, "actionVersion",
           "desktopApp", "desktopQuery", "desktopRequestDigest", "desktopGrantEpoch", "desktopLeaseOwner", "desktopLeaseFence", deadline)
        VALUES (${id}, ${effectId}, ${request.computerId}, ${userId}, ${spaceId}, ${runId},
          ${action}, 1, ${"app" in request ? request.app : null}, ${"query" in request ? (request.query ?? null) : null},
          CASE WHEN ${action} <> 'user_computer_observe' THEN desktop_request_digest(${JSON.stringify(request)}::jsonb) END,
          ${epoch}::uuid, ${lease.owner}, ${lease.fence}, ${deadline})
      `;
      if (!(await claimApprovedEffect(tx, effectId)))
        throw new Error("Desktop invocation lost its approved effect");
      return id;
    }),
  );
}

/** The socket dispatch and its reply both have to match the same original effect and grant generation. */
async function withInvocation(
  prisma: PrismaClient,
  scope: DesktopInvocationScope,
  invocationId: string,
  phase: "queued" | "claimed",
  write: (tx: Tx, received: boolean) => Promise<boolean>,
): Promise<boolean> {
  const { userId, spaceId, runId, effectId, lease, request } = scope;
  const action = actionFor(request);
  return runAsSystem("recheck a bound paired desktop action", () =>
    prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ epoch: string; deadline: Date; received: boolean }[]>`
        SELECT i."desktopGrantEpoch"::text AS epoch, i.deadline, i."desktopReceivedAt" IS NOT NULL AS received FROM device_invocations i
          JOIN external_effects e ON e.id = i."effectId" AND e."runId" = i."runId"
            AND e."spaceId" = i."spaceId" AND e.kind = i.action
          JOIN runs r ON r.id = i."runId" AND r."spaceId" = i."spaceId" AND r."userId" = i."userId"
        WHERE i.id = ${invocationId} AND i."effectId" = ${effectId} AND i."userId" = ${userId}
          AND i."runId" = ${runId} AND i."spaceId" = ${spaceId} AND i."deviceId" = ${request.computerId}
          AND i."desktopLeaseOwner" = ${lease.owner} AND i."desktopLeaseFence" = ${lease.fence}
          AND i.action = ${action} AND i."actionVersion" = 1 AND i.phase = ${phase}
          AND e.status = 'executing' AND e.result IS NULL
          AND (i."desktopRequestDigest" IS NULL OR desktop_owner_approved_action(r,e))
          AND device_invocation_matches(i, e) AND e.request = ${JSON.stringify(request)}::jsonb
          AND r.status = 'running' AND r."leaseOwner" = ${lease.owner} AND r."leaseFence" = ${lease.fence}
        FOR UPDATE OF i,e FOR SHARE OF r
      `;
      if (!row) return false;
      const epoch = await getDesktopGrant(
        tx,
        { userId, deviceId: request.computerId },
        undefined,
        action,
      );
      const window = await currentWindow(tx, runId, row.deadline);
      if (!window?.leaseLive) return false;
      if (row.epoch !== epoch || !window.beforeDeadline) {
        if (phase === "queued") {
          await completeExternalEffect(tx, effectId, "executing", notStarted(action));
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
export function refuseQueuedDesktopInvocation(
  prisma: PrismaClient,
  scope: DesktopInvocationScope,
  invocationId: string,
  result: { error: string },
) {
  return withInvocation(prisma, scope, invocationId, "queued", async (tx) => {
    await completeExternalEffect(tx, scope.effectId, "executing", { error: result.error });
    await tx.deviceInvocation.update({ where: { id: invocationId }, data: { phase: "expired" } });
    return true;
  });
}

export function claimDesktopInvocation(
  prisma: PrismaClient,
  scope: DesktopInvocationScope,
  invocationId: string,
) {
  return withInvocation(prisma, scope, invocationId, "queued", async (tx) => {
    await tx.deviceInvocation.update({ where: { id: invocationId }, data: { phase: "claimed" } });
    return true;
  });
}

export function completeDesktopInvocation(
  prisma: PrismaClient,
  scope: DesktopInvocationScope,
  invocationId: string,
  storedResult: unknown,
) {
  // The receipt tracks delivery. Its original effect remains the single owner of the outcome.
  const schema =
    "command" in scope.request
      ? storedShellResult
      : "actions" in scope.request
        ? z.union([
            storedObservation,
            z.strictObject({
              completed: z.number().int().min(0).max(scope.request.actions.length),
              error: z.string().optional(),
            }),
          ])
        : storedObservation;
  const summary = schema.safeParse(storedResult);
  if (!summary.success) return Promise.resolve(false);
  return withInvocation(prisma, scope, invocationId, "claimed", async (tx, received) => {
    if (!received && (!("error" in summary.data) || "completed" in summary.data)) return false;
    // The native driver may have performed part of a batch before it threw. Only a
    // counted action result can settle that failure after native delivery.
    if (
      received &&
      ("actions" in scope.request || "command" in scope.request) &&
      "error" in summary.data &&
      !("completed" in summary.data)
    )
      return false;
    return completeExternalEffect(tx, scope.effectId, "executing", summary.data);
  });
}

/** A request ID in a socket frame carries no authority. The signed-in, paired target consumes
 * its one delivery under the same device/credential/active-grant locks as the HTTP caller. */
async function consumeDesktopDelivery(
  tx: Tx,
  target: { deviceId: string; userId: string },
  verifyGrant: () => Promise<string | null>,
  request: Delivery,
  action: DesktopAction,
  approved: DesktopInvocationRequest,
): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ deadline: Date; epoch: string }[]>`
    SELECT i.deadline, i."desktopGrantEpoch"::text AS epoch FROM device_invocations i
      JOIN external_effects e ON e.id = i."effectId" AND e.kind = i.action
        AND e."runId" = i."runId" AND e."spaceId" = i."spaceId"
      JOIN runs r ON r.id = i."runId" AND r."spaceId" = i."spaceId" AND r."userId" = i."userId"
    WHERE i.id = ${request.invocationId} AND i."deviceId" = ${target.deviceId} AND i."userId" = ${target.userId}
      AND i."runId" = ${request.runId} AND r."botId" = ${request.botId} AND r.status = 'running'
      AND r."leaseOwner" = i."desktopLeaseOwner" AND r."leaseFence" = i."desktopLeaseFence"
      AND i.action = ${action} AND i."actionVersion" = 1 AND i.phase = 'claimed'
      AND i."desktopReceivedAt" IS NULL AND e.status = 'executing' AND e.result IS NULL
      AND (i."desktopRequestDigest" IS NULL OR desktop_owner_approved_action(r,e))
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

type Delivery = { invocationId: string; runId: string; botId: string };
type Target = { deviceId: string; userId: string };

export function consumeDesktopObserveDelivery(
  tx: Tx,
  target: Target,
  verifyGrant: () => Promise<string | null>,
  request: Delivery & Omit<DesktopObserveRequest, "computerId">,
) {
  return consumeDesktopDelivery(tx, target, verifyGrant, request, USER_COMPUTER_OBSERVE_TOOL, {
    computerId: target.deviceId,
    app: request.app,
    ...(request.query !== undefined ? { query: request.query } : {}),
  });
}

export function consumeDesktopActDelivery(
  tx: Tx,
  target: Target,
  verifyGrant: () => Promise<string | null>,
  request: Delivery & Omit<DesktopActRequest, "computerId">,
) {
  return consumeDesktopDelivery(tx, target, verifyGrant, request, USER_COMPUTER_ACT_TOOL, {
    computerId: target.deviceId,
    app: request.app,
    actions: request.actions,
  });
}

export function consumeDesktopShellDelivery(
  tx: Tx,
  target: Target,
  verifyGrant: () => Promise<string | null>,
  request: Delivery & { approvedShell: Omit<DesktopShellRequest, "computerId"> },
) {
  const approved = desktopShellRequest.safeParse({
    ...request.approvedShell,
    computerId: target.deviceId,
  });
  if (!approved.success) return Promise.resolve(false);
  return consumeDesktopDelivery(
    tx,
    target,
    verifyGrant,
    request,
    USER_COMPUTER_SHELL_TOOL,
    approved.data,
  );
}

export const stageDesktopObserveInvocation = stageDesktopInvocation;
export const claimDesktopObserveInvocation = claimDesktopInvocation;
export const completeDesktopObserveInvocation = completeDesktopInvocation;
export const refuseQueuedDesktopObserveInvocation = refuseQueuedDesktopInvocation;
