import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { EXACT_SIGN_IN_CALLBACK_URL } from "@autobots/contracts";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";

/** Stored hashed (see `verification.storeIdentifier`), so the table never holds a usable code. */
export const EXACT_SIGN_IN_CODE_PREFIX = "exact-sign-in-";

/** Long enough for the app to come back from the browser and exchange the code. */
const CODE_EXPIRES_MS = 5 * 60_000;

const EXACT_PROTOCOL = new URL(EXACT_SIGN_IN_CALLBACK_URL).protocol;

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

/**
 * Any app on a device can register the Exact alpha's scheme, so a sign-in never returns its
 * session there. The return carries a one-time code instead, which only the app that started
 * the sign-in can exchange, with the verifier whose hash it sent as `challenge` (as in PKCE).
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
            if (destination.protocol !== EXACT_PROTOCOL) return;
            const challenge = destination.searchParams.get("challenge");
            destination.searchParams.delete("challenge");
            destination.searchParams.delete("cookie");
            const name = ctx.context.authCookies.sessionToken.name;
            const token = headers
              ?.getSetCookie()
              .find((cookie) => cookie.startsWith(`${name}=`))
              ?.split(";")[0]
              ?.slice(name.length + 1);
            if (challenge && token) {
              const code = randomBytes(32).toString("base64url");
              await ctx.context.internalAdapter.createVerificationValue({
                identifier: `${EXACT_SIGN_IN_CODE_PREFIX}${code}`,
                value: JSON.stringify({
                  challenge,
                  token: await symmetricEncrypt({
                    key: ctx.context.secretConfig,
                    data: decodeURIComponent(token),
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
          const { challenge, token } = JSON.parse(stored.value) as {
            challenge: string;
            token: string;
          };
          if (!sameChallenge(challenge, challengeOf(verifier))) throw invalidCode();
          return ctx.json({
            token: await symmetricDecrypt({ key: ctx.context.secretConfig, data: token }),
          });
        },
      ),
    },
  };
}
