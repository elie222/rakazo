import { randomBytes } from "node:crypto";
import { DESKTOP_SSO_RETURN_URL, EXACT_SIGN_IN_CALLBACK_URL } from "@rakazo/contracts";
import { decodePercentEncoded } from "@rakazo/core";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { CODE_EXPIRES_MS, consumeSignInCode, unreadableSession } from "./sign-in-code.js";

/** Stored hashed (see `verification.storeIdentifier`), so the table never holds a usable code. */
export const EXACT_SIGN_IN_CODE_PREFIX = "exact-sign-in-";

const EXACT_PROTOCOL = new URL(EXACT_SIGN_IN_CALLBACK_URL).protocol;
const DESKTOP_SSO_RETURN = new URL(DESKTOP_SSO_RETURN_URL);

/** The returns any app on the device can claim: the Exact alpha's scheme, and the desktop app's. */ function isAppReturn(
  destination: URL,
): boolean {
  return (
    destination.protocol === EXACT_PROTOCOL ||
    (destination.protocol === DESKTOP_SSO_RETURN.protocol &&
      destination.host === DESKTOP_SSO_RETURN.host)
  );
}

/**
 * Any app on a device can register the Exact alpha's scheme or the desktop app's, so a sign-in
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
            if (!isAppReturn(destination)) return;
            const challenge = destination.searchParams.get("challenge");
            destination.searchParams.delete("challenge");
            destination.searchParams.delete("cookie");
            const name = ctx.context.authCookies.sessionToken.name;
            const setCookies = headers?.getSetCookie() ?? [];
            if (challenge && setCookies.some((cookie) => cookie.startsWith(`${name}=`))) {
              const code = randomBytes(32).toString("base64url");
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
            }
            ctx.setHeader("location", destination.toString());
          }),
        },
      ],
    },
    endpoints: {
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
          const token = session
            ? decodePercentEncoded(session.split(";")[0]!.slice(session.indexOf("=") + 1))
            : null;
          // A present but unreadable session cookie must not report success with the
          // cookies: the desktop app installs them and completes the sign-in unchecked.
          if (session && !token) throw unreadableSession();
          return ctx.json({ token, setCookies });
        },
      ),
    },
  };
}
