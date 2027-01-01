import { randomBytes } from "node:crypto";
import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import { EmailRecipientRejectedError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
  sessionMiddleware,
} from "better-auth/api";
import { bearer } from "better-auth/plugins";
import type { EmailLocaleOf } from "./email.js";
import { accountDeletionEmail } from "./email.js";
import { isCurrentOidcAccount } from "./oidc.js";
import { issueSessionCode, reserveDeletionAttempt, verifySessionCode } from "./session-code.js";
import { sendPasswordlessSessionEmail } from "./session-email.js";

export const oidcProofKey = (sessionId: string) => `oidc-reauth-${sessionId}`;

export const deletionProofKey = (sessionId: string) => `delete-proof-${sessionId}`;
const deletionCodeKey = (sessionId: string) => `delete-code-${sessionId}`;

export function accountSecurity(
  email: TransactionalEmailProvider | undefined,
  emailLocaleOf: EmailLocaleOf,
  ssoName?: string,
  ssoIssuer?: string,
  passwordChangeEnabled = true,
  googleEnabled = false,
): BetterAuthPlugin {
  return {
    id: "account-security",
    endpoints: {
      accountSecurity: createAuthEndpoint(
        "/account-security",
        { method: "GET", use: [sessionMiddleware] },
        async (ctx) => {
          const credential = await ctx.context.internalAdapter.findCredentialAccount(
            ctx.context.session.user.id,
          );
          const proof = await ctx.context.internalAdapter.findVerificationValue(
            oidcProofKey(ctx.context.session.session.id),
          );
          const recent = await ctx.context.internalAdapter.findVerificationValue(
            deletionProofKey(ctx.context.session.session.id),
          );
          const accounts = await ctx.context.internalAdapter.findAccounts(
            ctx.context.session.user.id,
          );
          const ssoLinked = (
            await Promise.all(
              accounts.map((account) =>
                isCurrentOidcAccount(account, ssoIssuer, ctx.context.secretConfig),
              ),
            )
          ).some(Boolean);
          return ctx.json({
            recentDeletionAuth: Boolean(
              recent &&
                recent.value === ctx.context.session.user.id &&
                recent.expiresAt.getTime() > Date.now(),
            ),
            googleDeletion:
              googleEnabled && accounts.some((account) => account.providerId === "google"),
            freshOidcAuth: Boolean(
              proof &&
                proof.value === ctx.context.session.user.id &&
                proof.expiresAt.getTime() > Date.now(),
            ),
            ssoLinked,
            linkedProviderIds: [...new Set(accounts.map((account) => account.providerId))],
            hasPassword: Boolean(credential?.password),
            passwordChangeEnabled,
            emailDeletion: Boolean(email),
            sso: ssoName ? { name: ssoName } : null,
          });
        },
      ),
      requestAccountDeletion: createAuthEndpoint(
        "/request-account-deletion",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const user = ctx.context.session.user;
          await sendPasswordlessSessionEmail({
            email,
            emailLocaleOf,
            headers: ctx.headers,
            userId: user.id,
            findCredentialAccount: (id) => ctx.context.internalAdapter.findCredentialAccount(id),
            unavailable: {
              message: "Email deletion is not available",
              code: "EMAIL_DELETION_UNAVAILABLE",
            },
            prepare: async () => {
              await reserveDeletionAttempt(ctx.context.internalAdapter, user.id, "send");
              const token = await issueSessionCode(
                ctx.context.internalAdapter,
                deletionCodeKey(ctx.context.session.session.id),
                user.id,
              );
              return (locale) => accountDeletionEmail(user.email, token, locale);
            },
          });
          return ctx.json({ success: true });
        },
      ),
    },
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === "/delete-user" || ctx.path === "/delete-user/callback",
          handler: createAuthMiddleware(async (ctx) => {
            // Deletion codes are submitted through the CSRF-protected POST endpoint.
            // Never delete an account through a navigable GET callback.
            if (ctx.path === "/delete-user/callback") throw new APIError("FORBIDDEN");
            const session = await sessionForAuthHook(ctx);
            if (!session) throw new APIError("UNAUTHORIZED");
            const credential = await ctx.context.internalAdapter.findCredentialAccount(
              session.user.id,
            );
            const adapter = ctx.context.internalAdapter;
            if (!ctx.body?.password && !ctx.body?.token) {
              const recent = await adapter.findVerificationValue(
                deletionProofKey(session.session.id),
              );
              if (
                recent &&
                recent.value === session.user.id &&
                recent.expiresAt.getTime() > Date.now()
              )
                return;
            }
            if (credential?.password) {
              if (!ctx.body?.password) {
                throw new APIError("BAD_REQUEST", {
                  message: "Invalid password",
                  code: "INVALID_PASSWORD",
                });
              }
              return;
            }
            // Exchange the session-bound code for a private, single-use Better Auth token.
            // Never put a short code in the global deletion token namespace.
            if (typeof ctx.body?.token === "string" && /^\d{6}$/.test(ctx.body.token)) {
              await reserveDeletionAttempt(adapter, session.user.id, "verify");
              await verifySessionCode(
                adapter,
                deletionCodeKey(session.session.id),
                session.user.id,
                ctx.body.token,
              );
              const token = randomBytes(32).toString("hex");
              await adapter.createVerificationValue({
                identifier: `delete-account-${token}`,
                value: session.user.id,
                expiresAt: new Date(Date.now() + 60_000),
              });
              return { context: { body: { ...ctx.body, token } } };
            }
            // Previously emailed tokens remain usable until their original expiry.
            if (ctx.body?.token) return;
            const proof = await ctx.context.internalAdapter.findVerificationValue(
              oidcProofKey(session.session.id),
            );
            if (
              !proof ||
              proof.value !== session.user.id ||
              proof.expiresAt.getTime() <= Date.now()
            ) {
              throw new APIError("FORBIDDEN", {
                code: "REAUTHENTICATION_REQUIRED",
                message: "Sign in again or use an email code to delete your account",
              });
            }
          }),
        },
      ],
    },
  };
}

/**
 * Session rows hold the raw token, so a raw bearer could be replayed from a database
 * copy. A bearer must carry the signature the session cookie has.
 */
export const signedBearer = bearer({ requireSignature: true });

/**
 * The headers a valid signed bearer stands in for, or undefined when the request has none.
 * Hook results are applied after all before hooks, so hooks run this conversion themselves.
 */
export async function signedBearerHeaders(ctx: Parameters<typeof getSessionFromCtx>[0]) {
  const converted = await signedBearer.hooks.before[0]!.handler({ ...ctx, returnHeaders: false });
  return converted?.context.headers;
}

export async function sessionForAuthHook(ctx: Parameters<typeof getSessionFromCtx>[0]) {
  return getSessionFromCtx(
    { ...ctx, headers: (await signedBearerHeaders(ctx)) ?? ctx.headers },
    { disableCookieCache: true },
  );
}

/** Runs every cleanup even when one fails, then reports the first failure. */
export async function allThenThrow(work: readonly (Promise<unknown> | undefined)[]) {
  const failed = (await Promise.allSettled(work)).find((outcome) => outcome.status === "rejected");
  if (failed) throw failed.reason;
}

export async function revokeMcpOAuthGrants(
  prisma: Pick<PrismaClient, "oauthConsent" | "oauthRefreshToken" | "oauthAccessToken">,
  userId: string,
) {
  await prisma.oauthConsent.deleteMany({ where: { userId } });
  await prisma.oauthRefreshToken.deleteMany({ where: { userId } });
  await prisma.oauthAccessToken.deleteMany({ where: { userId } });
}

export function revokeAccountWideGrants(prisma: PrismaClient, userId: string) {
  return runAsSystem("revoke page apps and MCP OAuth grants with every sign-in", () =>
    allThenThrow([
      prisma.pageApp.deleteMany({ where: { userId } }),
      revokeMcpOAuthGrants(prisma, userId),
    ]),
  );
}

export async function revokeUnprovenCredentials(prisma: PrismaClient, userId: string) {
  // Auth requests carry a database context, which a batch $transaction([...]) cannot.
  await prisma.$transaction(async (tx) => {
    await tx.passkey.deleteMany({ where: { userId } });
    await tx.account.deleteMany({ where: { userId, providerId: { not: "credential" } } });
    await tx.messagingIdentity.deleteMany({ where: { userId } });
    await tx.messagingLinkCode.deleteMany({ where: { userId } });
    await tx.pageApp.deleteMany({ where: { userId } });
    await revokeMcpOAuthGrants(tx, userId);
    await tx.userDevice.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  });
}

/** Sends a verification email and routes permanent recipient rejections to `onError` instead of 500. */
export async function sendVerificationEmailOrWarn(
  email: Pick<TransactionalEmailProvider, "send">,
  message: Parameters<TransactionalEmailProvider["send"]>[0],
  onError?: (error: unknown) => void,
): Promise<void> {
  try {
    await email.send(message);
  } catch (error) {
    if (error instanceof EmailRecipientRejectedError) {
      onError?.(error);
      return;
    }
    throw error;
  }
}
