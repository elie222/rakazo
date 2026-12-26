import { isRecord } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";

/** Routes that end sessions other than the caller's own sign-out. Recorded per deleted session. */
export const REVOCATION_PATHS = new Set([
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/phone-pairing/revoke",
]);

/**
 * Whether a successful request ends every other sign-in, as someone does after losing a device.
 * Installed page apps hold their own tokens, so those end with it even when no session was left.
 */
export function signsOutEverywhere(path: string, body: unknown): boolean {
  if (path === "/revoke-sessions" || path === "/revoke-other-sessions") return true;
  return path === "/change-password" && isRecord(body) && body.revokeOtherSessions === true;
}

/** Removing a session that had only expired keeps its grants; every other ending does not. */
export function endsMcpGrants(path: string | undefined, expiresAt: Date) {
  const asked = path === "/sign-out" || Boolean(path && REVOCATION_PATHS.has(path));
  return asked || expiresAt > new Date();
}

/**
 * MCP refresh tokens outlive an expired browser session, so ending a sign-in on purpose has to
 * delete them. Every OAuth refresh token here belongs to an MCP client.
 */
export function revokeMcpGrants(prisma: PrismaClient, userId: string) {
  return runAsSystem("revoke MCP grants with every sign-in", () =>
    prisma.oauthRefreshToken.deleteMany({ where: { userId } }),
  );
}

/** Rotation after the session expired drops the link, so revoke by the authorization. */
export function revokeSessionMcpGrants(prisma: PrismaClient, sessionId: string) {
  return runAsSystem("revoke MCP grants with their sign-in", async () => {
    const grants = await prisma.oauthRefreshToken.findMany({
      where: { sessionId },
      select: { authorizationCodeId: true },
    });
    const codes = grants.flatMap((grant) => grant.authorizationCodeId ?? []);
    await prisma.oauthRefreshToken.deleteMany({
      where: { OR: [{ sessionId }, { authorizationCodeId: { in: codes } }] },
    });
  });
}

export async function revokeUnprovenCredentials(prisma: PrismaClient, userId: string) {
  // Auth requests carry a database context, which a batch $transaction([...]) cannot.
  await prisma.$transaction(async (tx) => {
    await tx.passkey.deleteMany({ where: { userId } });
    await tx.account.deleteMany({ where: { userId, providerId: { not: "credential" } } });
    await tx.messagingIdentity.deleteMany({ where: { userId } });
    await tx.messagingLinkCode.deleteMany({ where: { userId } });
    await tx.pageApp.deleteMany({ where: { userId } });
    await tx.oauthRefreshToken.deleteMany({ where: { userId } });
    await tx.oauthConsent.deleteMany({ where: { userId } });
    await tx.userDevice.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  });
}
