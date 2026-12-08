import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { DESKTOP_SSO_RETURN_URL, EXACT_SIGN_IN_CALLBACK_URL } from "@rakazo/contracts";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";

/** Stored hashed (see `verification.storeIdentifier`), so the table never holds a usable code. */
export const EXACT_SIGN_IN_CODE_PREFIX = "exact-sign-in-";

/** Long enough for the app to come back from the browser and exchange the code. */
const CODE_EXPIRES_MS = 5 * 60_000;

const EXACT_PROTOCOL = new URL(EXACT_SIGN_IN_CALLBACK_URL).protocol;
const DESKTOP_SSO_RETURN = new URL(DESKTOP_SSO_RETURN_URL);

const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

function sameChallenge(stored: string, candidate: string): boolean {
  const left = Buffer.from(stored);
  const right = Buffer.from(candidate);
  return left.length === right.length && timingSafeEqual(left, right);
}

const invalidCode = () =>
  new APIError("BAD_REQUEST", {
    message: "This sign-in has expired. Sign in again.",
    code: "INVALID_SIGN_IN_CODE",
  });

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
          const { code, verifier } = (ctx.body ?? {}) as { code?: unknown; verifier?: unknown };
          if (typeof code !== "string" || typeof verifier !== "string" || !code || !verifier)
            throw invalidCode();
          // Consuming is atomic, so a code works once, and a wrong verifier spends it too.
          const stored = await ctx.context.internalAdapter.consumeVerificationValue(
            `${EXACT_SIGN_IN_CODE_PREFIX}${code}`,
          );
          if (!stored) throw invalidCode();
          const { challenge, cookies } = JSON.parse(stored.value) as {
            challenge: string;
            cookies: string;
          };
          if (!sameChallenge(challenge, challengeOf(verifier))) throw invalidCode();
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
