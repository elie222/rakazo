import { PAYMENT_PASSKEY_REQUIRED } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "../database/client.js";
import { JsonObject, readJsonColumn } from "../database/json-column.js";

/** Allowing a payment card without the passkey its user asked payments to need. */
export class PaymentPasskeyRequiredError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Confirm this payment with your passkey.", PAYMENT_PASSKEY_REQUIRED);
  }
}

/** Whether allowing this approval pays, and its user asked to confirm payments with a passkey. */
export async function paymentNeedsPasskey(
  tx: Prisma.TransactionClient,
  userId: string,
  effect: { id: string; kind: string; request: Prisma.JsonValue },
): Promise<boolean> {
  if (!PAYMENT_APPROVAL_TOOLS.has(effect.kind)) return false;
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
  return Boolean(user?.paymentPasskeySince);
}

const PAYMENT_APPROVAL_TOOLS: ReadonlySet<string> = new Set(["browser_act", "computer_act"]);
