import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import type { USER_COMPUTER_ACT_TOOL } from "../../computers/host/user-computer-tools.js";
import { USER_COMPUTER_OBSERVE_TOOL } from "../../computers/host/user-computer-tools.js";

export type DesktopAction = typeof USER_COMPUTER_OBSERVE_TOOL | typeof USER_COMPUTER_ACT_TOOL;

type Target = { userId: string; deviceId: string };
type Pairing = { sessionId: string; credentialDigest: string };
type Grant = Pairing & { revision: string; allowed: boolean };

// Every grant change and claim takes this device lock. Unpairing, session replacement and
// session deletion cannot invalidate the proof between this check and the transaction's commit.
async function lockPairing(tx: Prisma.TransactionClient, target: Target): Promise<Pairing | null> {
  const [pairing] = await tx.$queryRaw<Pairing[]>`
    SELECT d."sessionId", d."tokenHash" AS "credentialDigest" FROM user_devices d
    JOIN "session" s ON s.id = d."sessionId" AND s."userId" = d."userId"
    JOIN "user" u ON u.id = d."userId"
    WHERE d.id = ${target.deviceId} AND d."userId" = ${target.userId}
      AND d."revokedAt" IS NULL AND d.platform IN ('darwin', 'win32') AND u."deactivatedAt" IS NULL
    FOR UPDATE OF d FOR SHARE OF s,u
  `;
  if (!pairing) return null;
  // Check the wall clock after any lock wait.
  const [live] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "session" WHERE id = ${pairing.sessionId} AND "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
  `;
  return live ? pairing : null;
}

async function readGrant(tx: Prisma.TransactionClient, deviceId: string, action: DesktopAction) {
  const [row] = await tx.$queryRaw<Grant[]>`
    SELECT "sessionId", "credentialDigest", revision::text, allowed
    FROM desktop_v1_grants WHERE "deviceId" = ${deviceId} AND action = ${action}
  `;
  return row;
}

function activeRevision(grant: Grant | undefined, pairing: Pairing) {
  return grant?.allowed &&
    grant.sessionId === pairing.sessionId &&
    grant.credentialDigest === pairing.credentialDigest
    ? grant.revision
    : null;
}

export async function getDesktopGrant(
  tx: Prisma.TransactionClient,
  target: Target,
  proof: Pairing | undefined,
  action: DesktopAction,
) {
  const pairing = await lockPairing(tx, target);
  if (
    proof &&
    (pairing?.sessionId !== proof.sessionId || pairing.credentialDigest !== proof.credentialDigest)
  )
    return null;
  return pairing ? activeRevision(await readGrant(tx, target.deviceId, action), pairing) : null;
}

/** The legacy route is available only until an owner first makes an explicit choice. */
export async function desktopEnrollment(
  prisma: PrismaClient,
  target: Target,
  action: DesktopAction,
) {
  const rows = await runAsSystem(
    "check paired desktop action enrollment",
    () =>
      prisma.$queryRaw<{ revision: string }[]>`
      SELECT g.revision::text FROM user_devices d JOIN desktop_v1_grants g ON g."deviceId" = d.id AND g.action = ${action}
      WHERE d.id = ${target.deviceId} AND d."userId" = ${target.userId}
    `,
  );
  return rows[0]?.revision ?? null;
}

export class DesktopActionInFlightError extends Error {}

type Decision = { method: "GET" | "DELETE" } | { method: "PUT"; expected: string | undefined };

async function writeDecision(
  tx: Prisma.TransactionClient,
  target: Target,
  pairing: Pairing,
  allowed: boolean,
  action: DesktopAction,
) {
  const { userId, deviceId } = target;
  const revision = randomUUID();
  if (action !== USER_COMPUTER_OBSERVE_TOOL) {
    // An old holder may still select its socket after claiming the effect. Serialize
    // enrollment with those claims and let any already-started legacy call settle.
    await tx.$executeRaw`SELECT lock_desktop_action_route(${userId}, ${action})`;
    if (allowed) {
      const [active] = await tx.$queryRaw<{ id: string }[]>`
        SELECT e.id FROM external_effects e JOIN runs r ON r.id = e."runId" AND r."spaceId" = e."spaceId"
        WHERE r."userId" = ${userId} AND e.kind = ${action} AND e.status = 'executing'
          AND e."desktopActionGrantRevision" IS NULL AND desktop_legacy_targets(e.request, ${deviceId}) LIMIT 1
      `;
      if (active) throw new DesktopActionInFlightError();
    }
  }
  // Older app versions own the observe row on this device throughout a rolling deployment.
  const update = { ...pairing, revision, allowed };
  if (action === USER_COMPUTER_OBSERVE_TOOL) {
    await tx.desktopObserveV1Grant.upsert({
      where: { deviceId },
      create: { deviceId, ...update },
      update,
    });
  } else {
    await tx.desktopActionV1Grant.upsert({
      where: { deviceId_action: { deviceId, action } },
      create: { deviceId, action, ...update },
      update,
    });
  }
  return { allowed, configured: true, etag: `"${revision}"` };
}

/** Authenticated target, paired sign-in and native grant prompt are separate from app approval. */
export async function manageDesktopGrant(
  prisma: PrismaClient,
  target: Target,
  proof: Pairing,
  decision: Decision,
  action: DesktopAction,
) {
  return runAsSystem("manage an action on the paired desktop", () =>
    prisma.$transaction(async (tx) => {
      const pairing = await lockPairing(tx, target);
      if (
        !pairing ||
        pairing.sessionId !== proof.sessionId ||
        pairing.credentialDigest !== proof.credentialDigest
      )
        return null;
      const previous = await readGrant(tx, target.deviceId, action);
      const tag = `"${previous?.revision ?? "initial"}"`;
      const active = Boolean(activeRevision(previous, pairing));
      if (decision.method === "GET")
        return { allowed: active, configured: Boolean(previous), etag: tag };
      if (decision.method === "PUT" && decision.expected !== tag) return "stale" as const;
      if (decision.method === "PUT" && active)
        return { allowed: true, configured: true, etag: tag };
      return writeDecision(tx, target, pairing, decision.method === "PUT", action);
    }),
  );
}

/** An owner may narrow an offline computer's authority from a different signed-in client. */
export async function revokeOwnedDesktopGrant(
  prisma: PrismaClient,
  target: Target,
  sessionId: string,
  action: DesktopAction,
) {
  return runAsSystem("revoke the account owner's desktop action grant", () =>
    prisma.$transaction(async (tx) => {
      const [pairing] = await tx.$queryRaw<Pairing[]>`
        SELECT d."sessionId", d."tokenHash" AS "credentialDigest" FROM user_devices d
        JOIN "user" u ON u.id = d."userId"
        JOIN "session" s ON s."userId" = u.id AND s.id = ${sessionId}
        WHERE d.id = ${target.deviceId} AND d."userId" = ${target.userId} AND d."sessionId" IS NOT NULL
          AND d."revokedAt" IS NULL AND d.platform IN ('darwin', 'win32') AND u."deactivatedAt" IS NULL
        FOR UPDATE OF d FOR SHARE OF s,u
      `;
      if (!pairing) return false;
      const [live] = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "session" WHERE id = ${sessionId} AND "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')`;
      if (!live) return false;
      await writeDecision(tx, target, pairing, false, action);
      return true;
    }),
  );
}

export const getDesktopObserveGrant = (
  tx: Prisma.TransactionClient,
  target: Target,
  proof?: Pairing,
) => getDesktopGrant(tx, target, proof, USER_COMPUTER_OBSERVE_TOOL);

export const desktopObserveEnrollment = (prisma: PrismaClient, target: Target) =>
  desktopEnrollment(prisma, target, USER_COMPUTER_OBSERVE_TOOL);

export const manageDesktopObserveGrant = (
  prisma: PrismaClient,
  target: Target,
  proof: Pairing,
  decision: Decision,
) => manageDesktopGrant(prisma, target, proof, decision, USER_COMPUTER_OBSERVE_TOOL);

export const revokeOwnedDesktopObserveGrant = (
  prisma: PrismaClient,
  target: Target,
  sessionId: string,
) => revokeOwnedDesktopGrant(prisma, target, sessionId, USER_COMPUTER_OBSERVE_TOOL);
