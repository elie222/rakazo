import { randomBytes } from "node:crypto";
import type { PairedPhoneSession } from "@rakazo/contracts";
import { MAX_PAIRED_DEVICE_NAME_LENGTH, PHONE_PAIRING_CODE_PATTERN } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";

/** Stored hashed (see `verification.storeIdentifier`), so the table never holds a usable code. */
export const PHONE_PAIRING_CODE_PREFIX = "phone-pairing-";
export const PAIRED_PHONE_USER_AGENT_PREFIX = "Rakazo Paired Phone: ";

/** Short-lived: enough to scan a QR code or paste the link, short enough to limit exposure. */
export const PHONE_PAIRING_CODE_TTL_MS = 5 * 60_000;

interface StoredPairingPayload {
  kind: "phone-pairing";
  userId: string;
  issuedBySessionId: string;
}

/** Strips control characters and bounds length so a device name is safe in session metadata and UI. */
function sanitizePairedDeviceName(raw: unknown): string {
  if (typeof raw !== "string") return "Phone";
  const cleaned = raw
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_PAIRED_DEVICE_NAME_LENGTH);
  return cleaned || "Phone";
}

function formatPairedPhoneUserAgent(deviceName: unknown): string {
  return `${PAIRED_PHONE_USER_AGENT_PREFIX}${sanitizePairedDeviceName(deviceName)}`;
}

function parsePairedPhoneDeviceName(userAgent: string | null | undefined): string | null {
  if (!userAgent || !userAgent.startsWith(PAIRED_PHONE_USER_AGENT_PREFIX)) return null;
  const name = userAgent.slice(PAIRED_PHONE_USER_AGENT_PREFIX.length).trim();
  return name || "Phone";
}

const invalidPairingCode = () =>
  new APIError("BAD_REQUEST", {
    message: "This pairing code is invalid or has expired. Create a new one on your computer.",
    code: "INVALID_PAIRING_CODE",
  });

/**
 * Authenticated, single-use, revocable phone pairing for Rakazo servers (including desktop
 * `This computer` hosts). Pairing codes are hashed at rest, expire in 5 minutes, are consumed
 * atomically on exchange, and only issue a session for the existing signed-in account — never
 * creating a new account or bypassing signup restrictions.
 */
export function phonePairing(
  prisma: PrismaClient,
  options?: {
    onSessionsRevoked?: (userId: string, sessionIds: string[]) => Promise<void>;
  },
): BetterAuthPlugin {
  return {
    id: "phone-pairing",
    endpoints: {
      createPhonePairing: createAuthEndpoint(
        "/phone-pairing/create",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          ctx.setHeader("cache-control", "no-store");
          const current = ctx.context.session;
          // Paired phones cannot mint new pairing codes; only a desktop/web session may pair phones.
          if (parsePairedPhoneDeviceName(current.session.userAgent) !== null) {
            throw new APIError("FORBIDDEN", {
              message: "Pair new phones from your computer.",
              code: "PAIRED_PHONE_CANNOT_PAIR",
            });
          }
          const code = randomBytes(32).toString("base64url");
          const expiresAt = new Date(Date.now() + PHONE_PAIRING_CODE_TTL_MS);
          const payload: StoredPairingPayload = {
            kind: "phone-pairing",
            userId: current.user.id,
            issuedBySessionId: current.session.id,
          };
          await ctx.context.internalAdapter.createVerificationValue({
            identifier: `${PHONE_PAIRING_CODE_PREFIX}${code}`,
            value: JSON.stringify(payload),
            expiresAt,
          });
          return ctx.json({ code, expiresAt: expiresAt.toISOString() });
        },
      ),
      exchangePhonePairing: createAuthEndpoint(
        "/phone-pairing/exchange",
        { method: "POST" },
        async (ctx) => {
          ctx.setHeader("cache-control", "no-store");
          const requestOrigin = ctx.headers?.get("origin")?.trim() ?? "";
          if (!requestOrigin || !(await ctx.context.isTrustedOrigin(requestOrigin))) {
            throw new APIError("FORBIDDEN", {
              message: "Invalid origin",
              code: "INVALID_ORIGIN",
            });
          }
          const { code, deviceName } = (ctx.body ?? {}) as {
            code?: unknown;
            deviceName?: unknown;
          };
          if (typeof code !== "string" || !PHONE_PAIRING_CODE_PATTERN.test(code)) {
            throw invalidPairingCode();
          }
          // Consuming is atomic, so a pairing code works at most once and cannot be replayed.
          const stored = await ctx.context.internalAdapter.consumeVerificationValue(
            `${PHONE_PAIRING_CODE_PREFIX}${code}`,
          );
          if (!stored || stored.expiresAt.getTime() <= Date.now()) {
            throw invalidPairingCode();
          }
          let payload: StoredPairingPayload;
          try {
            payload = JSON.parse(stored.value) as StoredPairingPayload;
          } catch {
            throw invalidPairingCode();
          }
          if (
            !payload ||
            payload.kind !== "phone-pairing" ||
            typeof payload.userId !== "string" ||
            !payload.userId
          ) {
            throw invalidPairingCode();
          }
          const user = await prisma.user.findUnique({
            where: { id: payload.userId },
            select: {
              id: true,
              email: true,
              name: true,
              emailVerified: true,
              image: true,
              createdAt: true,
              updatedAt: true,
              deactivatedAt: true,
            },
          });
          if (!user || user.deactivatedAt) {
            throw invalidPairingCode();
          }
          const session = await ctx.context.internalAdapter.createSession(user.id, false, {
            userAgent: formatPairedPhoneUserAgent(deviceName),
          });
          await setSessionCookie(ctx, { session, user });
          return ctx.json({
            user: { id: user.id, email: user.email, name: user.name },
          });
        },
      ),
      listPairedPhones: createAuthEndpoint(
        "/phone-pairing/list",
        { method: "GET", use: [sessionMiddleware] },
        async (ctx) => {
          ctx.setHeader("cache-control", "no-store");
          const rows = await prisma.session.findMany({
            where: {
              userId: ctx.context.session.user.id,
              expiresAt: { gt: new Date() },
              userAgent: { startsWith: PAIRED_PHONE_USER_AGENT_PREFIX },
            },
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              userAgent: true,
              createdAt: true,
              updatedAt: true,
              ipAddress: true,
            },
          });
          const sessions: PairedPhoneSession[] = rows.map((row) => ({
            sessionId: row.id,
            deviceName: parsePairedPhoneDeviceName(row.userAgent) ?? "Phone",
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
            ipAddress: row.ipAddress || null,
          }));
          return ctx.json({ sessions });
        },
      ),
      revokePairedPhones: createAuthEndpoint(
        "/phone-pairing/revoke",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          ctx.setHeader("cache-control", "no-store");
          const userId = ctx.context.session.user.id;
          const { sessionId, all } = (ctx.body ?? {}) as {
            sessionId?: unknown;
            all?: unknown;
          };
          if (all === true) {
            const targets = await prisma.session.findMany({
              where: {
                userId,
                userAgent: { startsWith: PAIRED_PHONE_USER_AGENT_PREFIX },
              },
              select: { id: true },
            });
            const ids = targets.map((row) => row.id);
            if (ids.length > 0) {
              await prisma.session.deleteMany({
                where: { id: { in: ids }, userId },
              });
            }
            // Cancel any unconsumed pairing codes issued by this user so they cannot be exchanged later.
            await prisma.verification.deleteMany({
              where: {
                value: {
                  contains: `"kind":"phone-pairing","userId":${JSON.stringify(userId)}`,
                },
              },
            });
            if (ids.length > 0) {
              await options?.onSessionsRevoked?.(userId, ids);
            }
            return ctx.json({ revoked: ids.length });
          }
          if (typeof sessionId !== "string" || !sessionId) {
            throw new APIError("BAD_REQUEST", {
              message: "Choose a paired phone to revoke.",
              code: "INVALID_SESSION_ID",
            });
          }
          const deleted = await prisma.session.deleteMany({
            where: {
              id: sessionId,
              userId,
              userAgent: { startsWith: PAIRED_PHONE_USER_AGENT_PREFIX },
            },
          });
          if (deleted.count > 0) {
            await options?.onSessionsRevoked?.(userId, [sessionId]);
          }
          return ctx.json({ revoked: deleted.count });
        },
      ),
    },
  };
}
