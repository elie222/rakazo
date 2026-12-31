import { createHash } from "node:crypto";
import type { GenericEndpointContext } from "@better-auth/core";
import { secretEquals } from "@rakazo/core/node/secret-equals";
import { getLogger } from "@rakazo/logging";
import { APIError } from "better-auth/api";

export const CODE_EXPIRES_MS = 5 * 60_000;

export const challengeOf = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");

function sameChallenge(stored: string, candidate: string): boolean {
  return secretEquals(candidate, stored);
}

const rejectCode = (prefix: string, reason: string) => {
  getLogger().warn("auth.sign_in_code.rejected", { prefix, reason });
  return new APIError("BAD_REQUEST", {
    message: "This sign-in has expired. Sign in again.",
    code: "INVALID_SIGN_IN_CODE",
  });
};

export async function consumeSignInCode(
  ctx: GenericEndpointContext,
  prefix: string,
  field: "cookies" | "token",
) {
  const { code, verifier } = (ctx.body ?? {}) as { code?: unknown; verifier?: unknown };
  if (typeof code !== "string" || typeof verifier !== "string" || !code || !verifier)
    throw rejectCode(prefix, "missing_params");
  // A wrong verifier must spend the code too.
  const stored = await ctx.context.internalAdapter.consumeVerificationValue(prefix + code);
  if (!stored) throw rejectCode(prefix, "not_found");
  const payload = JSON.parse(stored.value) as Record<string, string>;
  if (!payload.challenge || !sameChallenge(payload.challenge, challengeOf(verifier)))
    throw rejectCode(prefix, "challenge_mismatch");
  const encrypted = payload[field];
  if (!encrypted) throw rejectCode(prefix, "missing_payload");
  return encrypted;
}
