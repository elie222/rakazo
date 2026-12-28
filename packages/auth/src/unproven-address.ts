import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { sessionForAuthHook } from "./account-security.js";

export const SEND_SIGN_IN_CODE_PATH = "/email-otp/send-verification-otp";
export const CODE_SIGN_IN_PATH = "/sign-in/email-otp";
const REQUEST_RESET_PATH = "/request-password-reset";
const GUARDED_PATHS = new Set([REQUEST_RESET_PATH, SEND_SIGN_IN_CODE_PATH, CODE_SIGN_IN_PATH]);

const unprovenKey = (userId: string) => `unproven-address-${userId}`;

/** The stored record that nobody has shown they receive mail at this account's address. */
export function unprovenAddressRecord(userId: string) {
  // Kept until a code proves the address, so it must outlive the table's expiry cleanup.
  return {
    identifier: unprovenKey(userId),
    value: "unproven",
    expiresAt: new Date("9999-12-31T00:00:00Z"),
  };
}

export async function addressUnproven(prisma: PrismaClient, userId: string) {
  const where = { identifier: unprovenKey(userId) };
  return Boolean(await prisma.verification.findFirst({ where, select: { id: true } }));
}

const missing = async () => null;

/**
 * First-account setup takes the address as typed, so its mailbox may be someone else's. Until the
 * signed-in owner enters a code sent there, sign-in email treats the address as unknown.
 */
export function unprovenAddress(): BetterAuthPlugin {
  return {
    id: "unproven-address",
    hooks: {
      before: [
        {
          matcher: (ctx) => GUARDED_PATHS.has(ctx.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            const { internalAdapter } = ctx.context;
            const email: unknown = ctx.body?.email;
            // The endpoint refuses these itself.
            if (typeof email !== "string") return;
            const userId = (await internalAdapter.findUserByEmail(email.toLowerCase()))?.user.id;
            if (!userId || !(await internalAdapter.findVerificationValue(unprovenKey(userId))))
              return;
            if (ctx.path !== REQUEST_RESET_PATH) {
              if ((await sessionForAuthHook(ctx))?.user.id === userId) return;
              // Clearing an ended session's cookie would tell this address from others.
              ctx.responseHeaders.delete("set-cookie");
            }
            // The endpoint then answers as for an address with no account, or with no code sent.
            if (ctx.path === CODE_SIGN_IN_PATH)
              return {
                context: {
                  context: {
                    internalAdapter: {
                      findVerificationValue: missing,
                      consumeVerificationValue: missing,
                    },
                  },
                },
              };
            getLogger().warn("auth.unproven_address.email_withheld", { userId });
            if (ctx.path === SEND_SIGN_IN_CODE_PATH) return ctx.json({ success: true });
            return { context: { context: { internalAdapter: { findUserByEmail: missing } } } };
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => ctx.path === CODE_SIGN_IN_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const userId = ctx.context.newSession?.user.id;
            if (userId)
              await ctx.context.internalAdapter.deleteVerificationByIdentifier(unprovenKey(userId));
          }),
        },
      ],
    },
  };
}
