import {
  DESKTOP_SSO_RETURN_URL,
  EXACT_SIGN_IN_CALLBACK_URL,
  MOBILE_SSO_RETURN_URLS,
} from "@rakazo/contracts";
import { mintToken } from "@rakazo/core/node/opaque-token";
import { getLogger } from "@rakazo/logging";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { CODE_EXPIRES_MS, challengeOf, consumeSignInCode } from "./sign-in-code.js";

/** Stored hashed (see `verification.storeIdentifier`), so the table never holds a usable code. */
export const EXACT_SIGN_IN_CODE_PREFIX = "exact-sign-in-";

const EXACT_PROTOCOL = new URL(EXACT_SIGN_IN_CALLBACK_URL).protocol;
const DESKTOP_RETURN = new URL(DESKTOP_SSO_RETURN_URL);
const MOBILE_RETURNS = MOBILE_SSO_RETURN_URLS.map((url) => new URL(url));

const returnsTo = (destination: URL, url: URL) =>
  destination.protocol === url.protocol && destination.host === url.host;

/**
 * Any app on a device can register the Exact alpha's scheme or Rakazo's, so a sign-in
 * never returns its session there. The return carries a one-time code instead, which only the
 * app that started the sign-in can exchange, with the verifier whose hash it sent as `challenge`
 * (as in PKCE). The exchange hands back every cookie the sign-in set, so the app ends up with
 * the session and the remembered accounts the server meant it to have.
 */
export function exactSignIn(): BetterAuthPlugin {
  return {
    id: "exact-sign-in",
    hooks: {
      after: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            const headers = ctx.context.responseHeaders;
            const location = headers?.get("location");
            if (!location || !URL.canParse(location)) return;
            const destination = new URL(location);
            const mobile = MOBILE_RETURNS.some((url) => returnsTo(destination, url));
            // The returns any app on the device can claim: the Exact alpha's scheme, and Rakazo's.
            if (
              destination.protocol !== EXACT_PROTOCOL &&
              !mobile &&
              !returnsTo(destination, DESKTOP_RETURN)
            )
              return;
            const challenge = destination.searchParams.get("challenge");
            const name = ctx.context.authCookies.sessionToken.name;
            const setCookies = headers?.getSetCookie() ?? [];
            const hasSession = setCookies.some((cookie) => cookie.startsWith(`${name}=`));
            // Mobile builds before 1.0.35 send no challenge and still read `cookie` from the redirect.
            if (mobile && !challenge) {
              if (hasSession)
                getLogger().info("auth.mobile_sso.legacy_cookie_fallback", {
                  host: destination.host,
                });
              return;
            }
            destination.searchParams.delete("challenge");
            destination.searchParams.delete("cookie");
            if (challenge && hasSession) {
              const code = mintToken();
              await ctx.context.internalAdapter.createVerificationValue({
                identifier: `${EXACT_SIGN_IN_CODE_PREFIX}${code}`,
                value: JSON.stringify({
                  challenge,
                  cookies: await symmetricEncrypt({
                    key: ctx.context.secretConfig,
                    data: JSON.stringify(setCookies),
                  }),
                }),
                expiresAt: new Date(Date.now() + CODE_EXPIRES_MS),
              });
              destination.searchParams.set("code", code);
            } else if (
              hasSession ||
              (!destination.searchParams.has("error") && destination.host !== "account")
            ) {
              // Stripping `cookie` without issuing `code` leaves the client with no session.
              getLogger().warn("auth.app_sso.missing_code", {
                protocol: destination.protocol,
                host: destination.host,
                hasChallenge: Boolean(challenge),
                hasSession,
              });
            }
            ctx.setHeader("location", destination.toString());
          }),
        },
      ],
    },
    endpoints: {
      /** The mobile app has no secure random source of its own, so its verifier comes from here. */
      startExactSignIn: createAuthEndpoint(
        "/exact-sign-in/start",
        { method: "POST" },
        async (ctx) => {
          const verifier = mintToken();
          return ctx.json({ verifier, challenge: challengeOf(verifier) });
        },
      ),
      exchangeExactSignIn: createAuthEndpoint(
        "/exact-sign-in/exchange",
        { method: "POST" },
        async (ctx) => {
          const cookies = await consumeSignInCode(ctx, EXACT_SIGN_IN_CODE_PREFIX, "cookies");
          const setCookies = JSON.parse(
            await symmetricDecrypt({ key: ctx.context.secretConfig, data: cookies }),
          ) as string[];
          const session = setCookies.find((cookie) =>
            /^(?:__Secure-)?better-auth\.session_token=/.exec(cookie),
          );
          return ctx.json({
            token: session
              ? decodeURIComponent(session.split(";")[0]!.slice(session.indexOf("=") + 1))
              : null,
            setCookies,
          });
        },
      ),
    },
  };
}
