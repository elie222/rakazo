import type { PrismaClient } from "@rakazo/db";
import type { BetterAuthOptions } from "better-auth";
import { getOAuthState } from "better-auth/api";
import { sessionForAuthHook } from "./account-security.js";
import { createAppleClientSecretCache } from "./apple-client-secret.js";
import { IDENTITY_CONFIRMATION_MS } from "./identity-confirmation.js";
import type { AppleProviderConfig, GoogleProviderConfig, SocialAuthConfig } from "./social.js";
import { appleUserInfo, googleEmailVerified } from "./social.js";

export function configuredSocialProviders(prisma: PrismaClient, social?: SocialAuthConfig) {
  const google = social?.providers.find(
    (provider): provider is GoogleProviderConfig => provider.id === "google",
  );
  const apple = social?.providers.find(
    (provider): provider is AppleProviderConfig => provider.id === "apple",
  );
  const appleSecret = apple ? createAppleClientSecretCache(apple) : undefined;
  return {
    ...(google
      ? {
          google: {
            clientId: google.clientId,
            clientSecret: google.clientSecret,
            mapProfileToUser: async (profile) => {
              const state = await getOAuthState();
              const context = state?.serverContext;
              // The callback verifies the ID token. Its issue time alone can reflect cached consent.
              const authTime = "auth_time" in profile ? profile.auth_time : undefined;
              if (
                context &&
                !state?.link &&
                typeof authTime === "number" &&
                Number.isFinite(authTime) &&
                authTime * 1000 <= Date.now()
              ) {
                context.googleAuthExpiresAt = authTime * 1000 + IDENTITY_CONFIRMATION_MS;
                context.googleSubject = profile.sub;
              }
              return {
                // An explicit link already proves control of the local account through
                // signed OAuth state; historical mailbox proof alone never admits signup.
                emailVerified:
                  googleEmailVerified(profile) ||
                  (profile.email_verified === true && Boolean(state?.link)),
              };
            },
          },
        }
      : {}),
    ...(apple && appleSecret
      ? {
          apple: {
            clientId: apple.clientId,
            get clientSecret() {
              return appleSecret.current();
            },
            getUserInfo: async (token: Parameters<typeof appleUserInfo>[1]) =>
              appleUserInfo(prisma, token, Boolean((await getOAuthState())?.link)),
          },
        }
      : {}),
  } satisfies BetterAuthOptions["socialProviders"];
}

export function googleAuthorizationParams(
  params: Record<string, string> | undefined,
  reauthenticate: boolean,
) {
  return {
    ...params,
    claims: JSON.stringify({ id_token: { auth_time: { essential: false } } }),
    ...(reauthenticate && { max_age: "0", prompt: "select_account" }),
  };
}

export async function reauthenticationRefusal(
  ctx: Parameters<typeof sessionForAuthHook>[0],
  providerId: string | undefined,
  action: string,
  userId: unknown,
) {
  const reauthentication = (await getOAuthState())?.serverContext;
  const expectedUser = reauthentication?.reauthUserId;
  if (typeof expectedUser === "string" && (action !== "sign-in" || userId !== expectedUser))
    return { error: "REAUTHENTICATION_REQUIRED" };
  if (typeof expectedUser === "string") {
    const current = await sessionForAuthHook(ctx);
    if (!reauthentication || reauthentication.reauthProviderId !== providerId)
      return { error: "REAUTHENTICATION_REQUIRED" };
    if (providerId === "google") {
      const original =
        typeof reauthentication.reauthSessionToken === "string"
          ? await ctx.context.internalAdapter.findSession(reauthentication.reauthSessionToken)
          : null;
      if (
        original?.user.id !== expectedUser ||
        original.session.expiresAt.getTime() <= Date.now() ||
        !Array.isArray(reauthentication.reauthAccountIds) ||
        !reauthentication.reauthAccountIds.includes(reauthentication.googleSubject) ||
        typeof reauthentication.googleAuthExpiresAt !== "number" ||
        reauthentication.googleAuthExpiresAt <= Date.now()
      )
        return { error: "REAUTHENTICATION_REQUIRED" };
    }
    if (current && current.session.token !== reauthentication?.reauthSessionToken)
      return { error: "REAUTHENTICATION_REQUIRED" };
  }
}
