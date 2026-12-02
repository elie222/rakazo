import { PAYMENT_PASSKEY_REQUIRED, PURCHASE_CHECKED_TOOLS } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "../database/client.js";
import { JsonObject, readJsonColumn } from "../database/json-column.js";

/** Allowing a payment card without the passkey its user asked payments to need. */
export class PaymentPasskeyRequiredError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Confirm this payment with your passkey.", PAYMENT_PASSKEY_REQUIRED);
  }
}

/** A passkey the caller verified for one approval, against the cutoff the setting had then. */
export type VerifiedPaymentPasskey = { approvalId: string; trustedSince: Date | null };

/**
 * Whether allowing this approval pays while its user confirms payments with a passkey, and no
 * passkey was verified for it under the setting as it stands now: one checked before the setting
 * was turned on, or turned on again, was checked against passkeys that may not count.
 */
export async function paymentNeedsPasskey(
  tx: Prisma.TransactionClient,
  userId: string,
  effect: { id: string; kind: string; request: Prisma.JsonValue },
  passkey: VerifiedPaymentPasskey | undefined,
): Promise<boolean> {
  if (!PURCHASE_CHECKED_TOOLS.has(effect.kind)) return false;
  const request = readJsonColumn(
    JsonObject,
    effect.request,
    { table: "external_effects", column: "request", id: effect.id },
    "reject",
  );
  // A checkout press, or typing a saved card: run-tool-request writes these from the page.
  if (request.purchaseApproval == null && request.cardApproval == null) return false;
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { paymentPasskeySince: true },
  });
  const since = user?.paymentPasskeySince;
  if (!since) return false;
  return passkey?.approvalId !== effect.id || passkey.trustedSince?.getTime() !== since.getTime();
}
