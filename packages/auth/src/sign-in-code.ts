import { createHash, timingSafeEqual } from "node:crypto";
import type { GenericEndpointContext } from "@better-auth/core";
import { APIError } from "better-auth/api";

export const CODE_EXPIRES_MS = 5 * 60_000;

export const challengeOf = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");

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

/** A sign-in whose session cookie cannot be read must not hand out the cookies unverified. */
export const unreadableSession = () =>
  new APIError("BAD_REQUEST", {
    message: "This sign-in could not be read. Sign in again.",
    code: "UNREADABLE_SESSION",
  });

export async function consumeSignInCode(
  ctx: GenericEndpointContext,
  prefix: string,
  field: "cookies" | "token",
) {
  const { code, verifier } = (ctx.body ?? {}) as { code?: unknown; verifier?: unknown };
  if (typeof code !== "string" || typeof verifier !== "string" || !code || !verifier)
    throw invalidCode();
  // A wrong verifier must spend the code too.
  const stored = await ctx.context.internalAdapter.consumeVerificationValue(prefix + code);
  if (!stored) throw invalidCode();
  const payload = JSON.parse(stored.value) as Record<string, string>;
  if (!payload.challenge || !sameChallenge(payload.challenge, challengeOf(verifier)))
    throw invalidCode();
  const encrypted = payload[field];
  if (!encrypted) throw invalidCode();
  return encrypted;
}
