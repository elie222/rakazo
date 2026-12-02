import type { Auth } from "@rakazo/auth";
import type { PasskeyAssertion } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { paymentPasskeySince } from "@rakazo/db";

/** What one passkey assertion may do: allow one approval card, or turn the setting one way. */
export type PaymentPasskeyPurpose = { approvalId: string } | { on: boolean };

const purposeKey = (purpose: PaymentPasskeyPurpose) =>
  "approvalId" in purpose
    ? `approval:${purpose.approvalId}`
    : `setting:${purpose.on ? "on" : "off"}`;

/**
 * Which passkeys may answer: any to turn the setting on, otherwise only those the user had when
 * they turned it on, so a passkey added later from a signed-in session cannot stand in for theirs.
 */
async function trustedSince(
  prisma: Pick<PrismaClient, "user">,
  userId: string,
  purpose: PaymentPasskeyPurpose,
): Promise<Date | null> {
  if ("on" in purpose && purpose.on) return null;
  return paymentPasskeySince(prisma, userId);
}

/** A passkey request for `purpose`, or null when the user has no passkey that may answer it. */
export async function paymentPasskeyRequest(
  deps: { prisma: Pick<PrismaClient, "user">; auth: Pick<Auth, "paymentPasskeyOptions"> },
  userId: string,
  purpose: PaymentPasskeyPurpose,
) {
  return deps.auth.paymentPasskeyOptions(
    userId,
    purposeKey(purpose),
    await trustedSince(deps.prisma, userId, purpose),
  );
}

/** Refuses unless the assertion is a passkey that may answer, for a request made for `purpose`. */
export async function requirePaymentPasskey(
  deps: { prisma: Pick<PrismaClient, "user">; auth: Pick<Auth, "verifyPaymentPasskey"> },
  userId: string,
  purpose: PaymentPasskeyPurpose,
  assertion: PasskeyAssertion,
): Promise<void> {
  const verified = await deps.auth.verifyPaymentPasskey(
    userId,
    purposeKey(purpose),
    await trustedSince(deps.prisma, userId, purpose),
    assertion,
  );
  if (!verified)
    throw new ClientError("FORBIDDEN", "That passkey could not be checked. Try again.");
}
