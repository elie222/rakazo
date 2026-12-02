import type { PrismaClient } from "@rakazo/db";
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import type { PasskeyRelyingParty } from "./passkey.js";

/** How long the person has to answer the passkey prompt. */
export const PAYMENT_PASSKEY_CHALLENGE_MS = 5 * 60_000;

/** Stored hashed (see `verification.storeIdentifier`), like the account export token. */
const CHALLENGE_PREFIX = "payment-passkey-";

type Verification = { value: string; expiresAt: Date };

type Deps = {
  prisma: Pick<PrismaClient, "passkey">;
  adapter: {
    createVerificationValue(data: Verification & { identifier: string }): Promise<unknown>;
    consumeVerificationValue(identifier: string): Promise<Verification | null>;
  };
  relyingParty: PasskeyRelyingParty;
};

/**
 * The user's passkeys that count: all of them, or only those added before `trustedSince`, so a passkey
 * added from a signed-in session after the setting was turned on cannot answer for it.
 */
const countedPasskeys = (userId: string, trustedSince: Date | null) =>
  trustedSince ? { userId, createdAt: { lt: trustedSince } } : { userId };

/**
 * A request for one of the user's passkeys, good for one `purpose` (one payment approval, or one
 * change to the setting) and only once. Null when the user has no passkey that counts.
 */
export async function paymentPasskeyOptions(
  { prisma, adapter, relyingParty }: Deps,
  userId: string,
  purpose: string,
  trustedSince: Date | null,
): Promise<PublicKeyCredentialRequestOptionsJSON | null> {
  const passkeys = await prisma.passkey.findMany({
    where: countedPasskeys(userId, trustedSince),
    select: { credentialID: true, transports: true },
  });
  if (!passkeys.length) return null;
  const options = await generateAuthenticationOptions({
    rpID: relyingParty.rpID,
    userVerification: "required",
    timeout: PAYMENT_PASSKEY_CHALLENGE_MS,
    allowCredentials: passkeys.map((passkey) => ({
      id: passkey.credentialID,
      transports: transportsOf(passkey.transports),
    })),
  });
  await adapter.createVerificationValue({
    identifier: `${CHALLENGE_PREFIX}${options.challenge}`,
    value: `${userId}:${purpose}`,
    expiresAt: new Date(Date.now() + PAYMENT_PASSKEY_CHALLENGE_MS),
  });
  return options;
}

const transportsOf = (stored: string | null) =>
  stored?.split(",") as AuthenticatorTransportFuture[] | undefined;

function challengeOf(response: AuthenticationResponseJSON): string | null {
  try {
    const client: unknown = JSON.parse(
      Buffer.from(response.response.clientDataJSON, "base64url").toString("utf8"),
    );
    const challenge = (client as { challenge?: unknown } | null)?.challenge;
    return typeof challenge === "string" && challenge ? challenge : null;
  } catch {
    return null;
  }
}

/**
 * Whether the assertion comes from one of the user's passkeys that counts, with the user verified, for a
 * challenge issued to this user for this `purpose`. The challenge is consumed first, so an
 * assertion is accepted at most once, whatever the outcome.
 */
export async function verifyPaymentPasskey(
  { prisma, adapter, relyingParty }: Deps,
  userId: string,
  purpose: string,
  trustedSince: Date | null,
  response: AuthenticationResponseJSON,
): Promise<boolean> {
  const challenge = challengeOf(response);
  if (!challenge) return false;
  const stored = await adapter.consumeVerificationValue(`${CHALLENGE_PREFIX}${challenge}`);
  if (
    !stored ||
    stored.expiresAt.getTime() <= Date.now() ||
    stored.value !== `${userId}:${purpose}`
  )
    return false;
  const passkey = await prisma.passkey.findFirst({
    where: { credentialID: response.id, ...countedPasskeys(userId, trustedSince) },
  });
  if (!passkey) return false;
  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: relyingParty.origins,
      expectedRPID: relyingParty.rpID,
      credential: {
        id: passkey.credentialID,
        publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64")),
        counter: passkey.counter,
        transports: transportsOf(passkey.transports),
      },
      requireUserVerification: true,
    });
  } catch {
    return false;
  }
  if (!verification.verified) return false;
  // Only from the counter it was checked against: of two uses at once, one is refused, never rolled back.
  const updated = await prisma.passkey.updateMany({
    where: { id: passkey.id, counter: passkey.counter },
    data: { counter: verification.authenticationInfo.newCounter },
  });
  return updated.count === 1;
}
