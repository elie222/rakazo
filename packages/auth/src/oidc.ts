import { createHash } from "node:crypto";
import { PROVIDER_SIGNED_OUT_PARAM } from "@rakazo/contracts";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, getOAuthState } from "better-auth/api";
import { genericOAuth } from "better-auth/plugins";
import type { TokenKey } from "./token-storage.js";
import { openIdToken } from "./token-storage.js";

const OIDC_FRESH_AGE = 5 * 60;
const OIDC_CLOCK_SKEW = 60;

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Discovery document to load when it is not `<issuer>/.well-known/openid-configuration`. */
  discoveryUrl?: string;
  /** The provider's logout endpoint. Set, signing out of Rakazo also signs out at the provider. */
  logoutUrl?: string;
  name: string;
  scopes: string[];
  allowSignupBypass: boolean;
  /** Read instead of `email_verified` when the ID token omits it, for IdPs that name it differently. */
  emailVerifiedClaim?: string;
  /** Fixed parameters added to every authorization request, such as a domain hint. */
  authorizationParams?: Record<string, string>;
}

/** Parameters the sign-in flow sets itself; a fixed value would break or weaken it. */
const PROTOCOL_AUTHORIZATION_PARAMS = new Set([
  "client_id",
  "code_challenge",
  "code_challenge_method",
  "nonce",
  "redirect_uri",
  "request",
  "request_uri",
  "response_mode",
  "response_type",
  "scope",
  "state",
]);

/** Reads `name=value&name=value`, refusing names the sign-in flow owns and names set twice. */
export function oidcAuthorizationParams(value: string | undefined): Record<string, string> {
  const params = new Map<string, string>();
  for (const [name, param] of new URLSearchParams(value?.trim() ?? "")) {
    if (!name || PROTOCOL_AUTHORIZATION_PARAMS.has(name.toLowerCase()))
      throw new Error(`OIDC_AUTHORIZATION_PARAMS cannot set ${name || "an unnamed parameter"}`);
    if (params.has(name)) throw new Error(`OIDC_AUTHORIZATION_PARAMS sets ${name} twice`);
    params.set(name, param);
  }
  return Object.fromEntries(params);
}

/** Whether the ID token proved the profile email: boolean `true` or the string "true", any case. */
export function oidcEmailVerified(profile: Record<string, unknown>, fallbackClaim?: string) {
  const claim =
    profile.email_verified === undefined && fallbackClaim
      ? profile[fallbackClaim]
      : profile.email_verified;
  return claim === true || (typeof claim === "string" && claim.toLowerCase() === "true");
}

/** Where the provider returns after signing someone out, under the auth base path. */
const OIDC_SIGNED_OUT_PATH = "/oidc/signed-out";

/** Discovery never gates API startup. Failed attempts share exponential backoff. */
export function oidcDiscovery(config: OidcConfig, options: { webOrigin: string }) {
  const generic = genericOAuth({
    config: [
      {
        providerId: "oidc",
        name: config.name,
        discoveryUrl:
          config.discoveryUrl ??
          `${config.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        scopes: [...new Set(["openid", "email", "profile", ...config.scopes])],
        authorizationUrlParams: config.authorizationParams,
        pkce: true,
        accountSubject: ({ profile }) => {
          if (typeof profile.sub !== "string" || !profile.sub.trim()) return "";
          // Subjects are unique within an issuer, never across different IdPs.
          return oidcAccountSubject(config.issuer, profile.sub);
        },
        requireIdTokenVerification: true,
        mapProfileToUser: (profile) => ({
          emailVerified: oidcEmailVerified(profile, config.emailVerifiedClaim),
        }),
      },
    ],
  });
  type Provider = Awaited<ReturnType<typeof generic.init>>["context"]["socialProviders"][number];
  let provider: Provider | undefined;
  let pending: Promise<Provider> | undefined;
  let nextAttempt = 0;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let availability: "checking" | "available" | "unavailable" = "checking";
  let resolveProvider: (() => Promise<Provider>) | undefined;
  const unavailable = () =>
    new APIError("SERVICE_UNAVAILABLE", {
      code: "SSO_UNAVAILABLE",
      message: "SSO is temporarily unavailable. Try again.",
    });
  const plugin: BetterAuthPlugin = {
    id: "oidc-discovery",
    init(ctx) {
      const schedule = (delay: number) => {
        if (disposed) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          void discover().catch(() => undefined);
        }, delay);
        timer.unref?.();
      };
      const discover = (): Promise<Provider> => {
        if (pending) return pending;
        if (Date.now() < nextAttempt) return Promise.reject(unavailable());
        pending = (async () => {
          let timeout: ReturnType<typeof setTimeout> | undefined;
          try {
            const result = await Promise.race([
              // The library may log upstream error detail. Keep discovery errors generic.
              generic.init({
                ...ctx,
                socialProviders: ctx.socialProviders.filter((item) => item.id !== "oidc"),
                logger: { ...ctx.logger, error: () => undefined },
              }),
              new Promise<never>((_, reject) => {
                timeout = setTimeout(() => reject(unavailable()), 8_000);
              }),
            ]);
            const discovered = result.context.socialProviders[0];
            if (
              !discovered ||
              typeof discovered === "function" ||
              discovered.issuer !== config.issuer
            )
              throw unavailable();
            provider = discovered;
            availability = "available";
            failures = 0;
            nextAttempt = 0;
            schedule(5 * 60_000);
            return discovered;
          } catch {
            provider = undefined;
            availability = "unavailable";
            const delay = Math.min(60_000, 1_000 * 2 ** Math.min(failures++, 6));
            nextAttempt = Date.now() + delay;
            schedule(delay);
            throw unavailable();
          } finally {
            clearTimeout(timeout);
            pending = undefined;
          }
        })();
        return pending;
      };
      schedule(0);
      const getProvider = () => (provider ? Promise.resolve(provider) : discover());
      resolveProvider = getProvider;
      const lazy: Provider = {
        id: "oidc",
        name: config.name,
        issuer: config.issuer,
        requiresIdTokenNonce: true,
        createAuthorizationURL: async (data) => {
          const url = await (await getProvider()).createAuthorizationURL(data);
          // Only authenticated, server-bound reauthentication needs an interactive
          // provider login. Apply these last so client parameters cannot weaken it.
          const expectedUser = (await getOAuthState())?.serverContext?.reauthUserId;
          if (typeof expectedUser === "string") {
            url.searchParams.set("prompt", "login");
            url.searchParams.set("max_age", "0");
          }
          // Better Auth's state read/delete is not atomic. Consume a separate
          // server-side marker before code exchange, including concurrent callbacks.
          // Better Auth's Expo plugin probes providers with a synthetic request
          // that has no ID token nonce. Only real OIDC sign-ins need this marker.
          if (typeof data.idTokenNonce === "string" && data.idTokenNonce.length > 0) {
            await ctx.internalAdapter.createVerificationValue({
              identifier: `oidc-callback-${data.state}`,
              value: data.idTokenNonce,
              expiresAt: new Date(Date.now() + 10 * 60_000),
            });
          }
          return url;
        },
        validateAuthorizationCode: async (data) => {
          const state = await getOAuthState();
          const marker = await ctx.internalAdapter.consumeVerificationValue(
            `oidc-callback-${state?.oauthState}`,
          );
          if (!marker || marker.value !== state?.idTokenNonce) return null;
          return (await getProvider()).validateAuthorizationCode(data);
        },
        getUserInfo: async (tokens) => {
          if (!tokens.idToken) return null;
          let claims: Record<string, unknown>;
          try {
            claims = JSON.parse(
              Buffer.from(tokens.idToken.split(".")[1] ?? "", "base64url").toString(),
            );
          } catch {
            return null;
          }
          // Reject malformed identity claims before the library can fall back to
          // userinfo. None of these claims are trusted until verification below.
          if (claims?.iss !== config.issuer || typeof claims.sub !== "string" || !claims.sub.trim())
            return null;
          // The provider verifies the signature, issuer, audience and nonce first.
          const info = await (await getProvider()).getUserInfo(tokens);
          if (!info?.data || !("sub" in info.data) || info.data.sub !== claims.sub) return null;
          const context = (await getOAuthState())?.serverContext;
          if (typeof context?.reauthUserId === "string") {
            const startedAt = context.reauthStartedAt;
            const { auth_time: authTime } = claims;
            const now = Math.floor(Date.now() / 1_000);
            const accountId = oidcAccountSubject(config.issuer, claims.sub);
            const account = await ctx.internalAdapter.findAccountByKey({
              providerId: "oidc",
              accountId,
            });
            const session =
              typeof context.reauthSessionToken === "string"
                ? await ctx.internalAdapter.findSession(context.reauthSessionToken)
                : null;
            if (
              !Array.isArray(context.reauthAccountIds) ||
              !context.reauthAccountIds.includes(accountId) ||
              account?.userId !== context.reauthUserId ||
              session?.user.id !== context.reauthUserId ||
              session.session.expiresAt.getTime() <= Date.now() ||
              typeof startedAt !== "number" ||
              !Number.isSafeInteger(startedAt) ||
              typeof authTime !== "number" ||
              !Number.isFinite(authTime) ||
              authTime < startedAt - OIDC_CLOCK_SKEW ||
              authTime > now + OIDC_CLOCK_SKEW ||
              authTime <= now - OIDC_FRESH_AGE
            )
              return null;
            // Request-local parsed state: never persist callback-derived fields in
            // the reusable OAuth record. Skew must not extend the proof lifetime.
            context.reauthExpiresAt = (Math.min(authTime, now) + OIDC_FRESH_AGE) * 1_000;
          }
          return info;
        },
        // The return address is fixed, so the operator registers one for every app, and a
        // client's callbackURL never reaches the provider.
        createEndSessionURL: config.logoutUrl
          ? async (data) => {
              const url = new URL(config.logoutUrl!);
              const idToken = await openIdToken(ctx.secretConfig, data.idToken);
              // A token from an earlier issuer would only be refused as the hint.
              if (idToken && idTokenIssuer(idToken) === config.issuer)
                url.searchParams.set("id_token_hint", idToken);
              url.searchParams.set("client_id", config.clientId);
              url.searchParams.set(
                "post_logout_redirect_uri",
                `${ctx.baseURL}${OIDC_SIGNED_OUT_PATH}`,
              );
              return url;
            }
          : undefined,
        accountSubject: async (data) => {
          const resolved = await getProvider();
          if (!resolved.accountSubject) throw unavailable();
          return resolved.accountSubject(data);
        },
        refreshAccessToken: async (token, context) => {
          const resolved = await getProvider();
          if (!resolved.refreshAccessToken) throw unavailable();
          return resolved.refreshAccessToken(token, context);
        },
      };
      return { context: { socialProviders: [lazy, ...ctx.socialProviders] } };
    },
    ...(config.logoutUrl
      ? {
          endpoints: {
            oidcSignedOut: createAuthEndpoint(
              OIDC_SIGNED_OUT_PATH,
              { method: "GET" },
              // A fixed destination: nothing the provider sends back picks where this goes. The
              // browser may not be the one that signed out (desktop uses the default browser), so
              // the mark keeps its sign-in page from starting SSO again by itself.
              async (ctx) => {
                const signIn = new URL("/sign-in", options.webOrigin);
                signIn.searchParams.set(PROVIDER_SIGNED_OUT_PARAM, "1");
                throw ctx.redirect(signIn.href);
              },
            ),
          },
        }
      : {}),
  };
  return {
    plugin,
    availability: () => availability,
    /** The Expo proxy must only send a browser to the provider's real authorization endpoint. */
    isAuthorizationURL: async (value: string) => {
      if (!resolveProvider) return false;
      const endpoint = await (await resolveProvider()).createAuthorizationURL({
        state: "probe",
        codeVerifier: "probe",
        redirectURI: config.issuer,
      });
      const url = URL.parse(value);
      return url?.origin === endpoint.origin && url.pathname === endpoint.pathname;
    },
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
    },
  };
}

export function oidcAccountSubject(issuer: string, subject: string) {
  return createHash("sha256")
    .update(JSON.stringify([issuer, subject]))
    .digest("hex");
}

function idTokenIssuer(idToken: string): unknown {
  try {
    return JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString())?.iss;
  } catch {
    return undefined;
  }
}

/** Stored ID tokens were verified during linking; bind their subject to the stored account ID. */
export async function isCurrentOidcAccount(
  account: { providerId: string; accountId: string; idToken?: string | null },
  issuer: string | undefined,
  key: TokenKey,
) {
  if (!issuer || account.providerId !== "oidc") return false;
  const idToken = await openIdToken(key, account.idToken);
  if (!idToken) return false;
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString());
    return (
      claims.iss === issuer &&
      typeof claims.sub === "string" &&
      account.accountId === oidcAccountSubject(issuer, claims.sub)
    );
  } catch {
    return false;
  }
}
