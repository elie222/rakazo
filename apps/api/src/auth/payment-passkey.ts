import type { Auth } from "@rakazo/auth";
import type { PasskeyAssertion } from "@rakazo/contracts";
import { NO_PASSKEY, NO_TRUSTED_PASSKEY } from "@rakazo/contracts";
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

/** A passkey request for `purpose`. Refused when the user has no passkey that may answer it. */
export async function paymentPasskeyRequest(
  deps: { prisma: Pick<PrismaClient, "user">; auth: Pick<Auth, "paymentPasskeyOptions"> },
  userId: string,
  purpose: PaymentPasskeyPurpose,
) {
  const since = await trustedSince(deps.prisma, userId, purpose);
  const options = await deps.auth.paymentPasskeyOptions(userId, purposeKey(purpose), since);
  if (options) return options;
  // Adding a passkey cannot help once the setting is on: only the ones it was turned on with count.
  if (since)
    throw new ClientError(
      "BAD_REQUEST",
      "Use a passkey you had when you turned this on.",
      NO_TRUSTED_PASSKEY,
    );
  throw new ClientError("BAD_REQUEST", "Add a passkey first.", NO_PASSKEY);
}

/**
 * Refuses unless the assertion is a passkey that may answer, for a request made for `purpose`.
 * Returns the cutoff it was checked against, for the write to confirm the setting still has it.
 */
export async function requirePaymentPasskey(
  deps: { prisma: Pick<PrismaClient, "user">; auth: Pick<Auth, "verifyPaymentPasskey"> },
  userId: string,
  purpose: PaymentPasskeyPurpose,
  assertion: PasskeyAssertion,
): Promise<Date | null> {
  const since = await trustedSince(deps.prisma, userId, purpose);
  const verified = await deps.auth.verifyPaymentPasskey(
    userId,
    purposeKey(purpose),
    since,
    assertion,
  );
  if (!verified)
    throw new ClientError("FORBIDDEN", "That passkey could not be checked. Try again.");
  return since;
}
