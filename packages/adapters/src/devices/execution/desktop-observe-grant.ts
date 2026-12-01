import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import type {
  USER_COMPUTER_ACT_TOOL,
  USER_COMPUTER_SHELL_TOOL,
} from "../../computers/host/user-computer-tools.js";
import { USER_COMPUTER_OBSERVE_TOOL } from "../../computers/host/user-computer-tools.js";

export type DesktopAction =
  | typeof USER_COMPUTER_OBSERVE_TOOL
  | typeof USER_COMPUTER_ACT_TOOL
  | typeof USER_COMPUTER_SHELL_TOOL;

/** A configured write without permission. Real action grant revisions can never use it. */
export const DESKTOP_WRITE_UNGRANTED_REVISION = "00000000-0000-0000-0000-000000000000";

type Target = { userId: string; deviceId: string };
type Pairing = { sessionId: string; credentialDigest: string };
type Grant = Pairing & { revision: string; allowed: boolean };

// Every grant change and claim takes this device lock. Unpairing, session replacement and
// session deletion cannot invalidate the proof between this check and the transaction's commit.
async function lockPairing(
  tx: Prisma.TransactionClient,
  target: Target,
  action: DesktopAction,
): Promise<Pairing | null> {
  const [pairing] = await tx.$queryRaw<Pairing[]>`
    SELECT d."sessionId", d."tokenHash" AS "credentialDigest" FROM user_devices d
    JOIN "session" s ON s.id = d."sessionId" AND s."userId" = d."userId"
    JOIN "user" u ON u.id = d."userId"
    WHERE d.id = ${target.deviceId} AND d."userId" = ${target.userId}
      AND d."revokedAt" IS NULL AND (d.platform IN ('darwin', 'win32') OR (d.platform = 'linux' AND ${action} = 'user_computer_shell')) AND u."deactivatedAt" IS NULL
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
  const pairing = await lockPairing(tx, target, action);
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
  const [grant] = await runAsSystem(
    "check paired desktop action enrollment",
    () =>
      prisma.$queryRaw<{ revision: string }[]>`
      SELECT CASE WHEN g.action = ${USER_COMPUTER_OBSERVE_TOOL} OR (
        g.allowed AND d."revokedAt" IS NULL AND g."credentialDigest" = d."tokenHash"
        AND (d.platform IN ('darwin', 'win32') OR (d.platform = 'linux' AND g.action = 'user_computer_shell'))
        AND EXISTS (
          SELECT 1 FROM "session" s JOIN "user" u ON u.id = s."userId"
          WHERE s.id = g."sessionId" AND s.id = d."sessionId" AND s."userId" = d."userId"
            AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') AND u."deactivatedAt" IS NULL
        )
      ) THEN g.revision::text ELSE ${DESKTOP_WRITE_UNGRANTED_REVISION} END AS revision
      FROM user_devices d JOIN desktop_v1_grants g ON g."deviceId" = d.id AND g.action = ${action}
      WHERE d.id = ${target.deviceId} AND d."userId" = ${target.userId}
    `,
  );
  return grant?.revision ?? null;
}

export class DesktopActionInFlightError extends Error {
  constructor() {
    super("Finish the pending desktop action before changing this permission");
  }
}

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
    // Old cards and their socket holder must finish on the route that admitted them.
    await tx.$executeRaw`SELECT lock_desktop_action_route(${userId}, ${action})`;
    // compat-shim(after v0.16.0) The preview API calls desktop_write_in_flight(text,text).
    // Drop that wrapper in a new deferred migration when due.
    const [active] = await tx.$queryRaw<{ active: number }[]>`
      SELECT 1 AS active WHERE desktop_write_blocks_enrollment(${userId}, ${deviceId}, ${allowed})
    `;
    if (active) throw new DesktopActionInFlightError();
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
      const pairing = await lockPairing(tx, target, action);
      if (
        !pairing ||
        pairing.sessionId !== proof.sessionId ||
        pairing.credentialDigest !== proof.credentialDigest
      )
        return null;
      const previous = await readGrant(tx, target.deviceId, action);
      // The compatibility view reports the sibling's enrollment without granting this action.
      const revision = previous?.revision;
      const tag = `"${revision && revision !== DESKTOP_WRITE_UNGRANTED_REVISION ? revision : "initial"}"`;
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
          AND d."revokedAt" IS NULL AND (d.platform IN ('darwin', 'win32') OR (d.platform = 'linux' AND ${action} = 'user_computer_shell')) AND u."deactivatedAt" IS NULL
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
