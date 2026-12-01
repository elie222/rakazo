import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";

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

async function readGrant(tx: Prisma.TransactionClient, deviceId: string) {
  const [row] = await tx.$queryRaw<Grant[]>`
    SELECT "sessionId", "credentialDigest", revision::text, allowed
    FROM desktop_observe_v1_grants WHERE "deviceId" = ${deviceId}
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

export async function getDesktopObserveGrant(
  tx: Prisma.TransactionClient,
  target: Target,
  proof?: Pairing,
) {
  const pairing = await lockPairing(tx, target);
  if (
    proof &&
    (pairing?.sessionId !== proof.sessionId || pairing.credentialDigest !== proof.credentialDigest)
  )
    return null;
  return pairing ? activeRevision(await readGrant(tx, target.deviceId), pairing) : null;
}

/** The legacy route is available only until an owner first makes an explicit choice. */
export async function desktopObserveEnrollment(prisma: PrismaClient, target: Target) {
  const rows = await runAsSystem(
    "check desktop observation enrollment",
    () =>
      prisma.$queryRaw<{ revision: string }[]>`
      SELECT g.revision::text FROM user_devices d JOIN desktop_observe_v1_grants g ON g."deviceId" = d.id
      WHERE d.id = ${target.deviceId} AND d."userId" = ${target.userId}
    `,
  );
  return rows[0]?.revision ?? null;
}

type Decision = { method: "GET" | "DELETE" } | { method: "PUT"; expected: string | undefined };

async function writeDecision(
  tx: Prisma.TransactionClient,
  deviceId: string,
  pairing: Pairing,
  allowed: boolean,
) {
  const revision = randomUUID();
  await tx.$executeRaw`
    INSERT INTO desktop_observe_v1_grants ("deviceId", "sessionId", "credentialDigest", revision, allowed)
    VALUES (${deviceId}, ${pairing.sessionId}, ${pairing.credentialDigest}, ${revision}::uuid, ${allowed})
    ON CONFLICT ("deviceId") DO UPDATE SET "sessionId" = EXCLUDED."sessionId",
      "credentialDigest" = EXCLUDED."credentialDigest", revision = EXCLUDED.revision, allowed = EXCLUDED.allowed
  `;
  return { allowed, configured: true, etag: `"${revision}"` };
}

/** Authenticated target, paired sign-in and native grant prompt are separate from app approval. */
export async function manageDesktopObserveGrant(
  prisma: PrismaClient,
  target: Target,
  proof: Pairing,
  decision: Decision,
) {
  return runAsSystem("manage observation on the paired desktop", () =>
    prisma.$transaction(async (tx) => {
      const pairing = await lockPairing(tx, target);
      if (
        !pairing ||
        pairing.sessionId !== proof.sessionId ||
        pairing.credentialDigest !== proof.credentialDigest
      )
        return null;
      const previous = await readGrant(tx, target.deviceId);
      const tag = `"${previous?.revision ?? "initial"}"`;
      const active = Boolean(activeRevision(previous, pairing));
      if (decision.method === "GET")
        return { allowed: active, configured: Boolean(previous), etag: tag };
      if (decision.method === "PUT" && decision.expected !== tag) return "stale" as const;
      if (decision.method === "PUT" && active)
        return { allowed: true, configured: true, etag: tag };
      return writeDecision(tx, target.deviceId, pairing, decision.method === "PUT");
    }),
  );
}

/** An owner may narrow an offline computer's authority from a different signed-in client. */
export async function revokeOwnedDesktopObserveGrant(
  prisma: PrismaClient,
  target: Target,
  sessionId: string,
) {
  return runAsSystem("revoke the account owner's desktop observation grant", () =>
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
      await writeDecision(tx, target.deviceId, pairing, false);
      return true;
    }),
  );
}
