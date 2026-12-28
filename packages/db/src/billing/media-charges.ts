import type { PrismaClient } from "../database/client.js";
import { runAsSystemInTransaction } from "../database/row-security.js";

/**
 * compat-shim(after v0.46.0): a generation the previous release admitted against the separate media
 * allowance is charged there once, inside the transaction that stores its output; a repeat for the
 * same source changes nothing. New generations hold and settle on the credit ledger.
 */
export async function chargeMedia(
  tx: Pick<PrismaClient, "mediaCharge" | "$queryRaw">,
  charge: { organizationId: string; source: string; kind: string; amountMicros: number },
): Promise<void> {
  await runAsSystemInTransaction(tx, "charge an organization's media balance", () =>
    tx.mediaCharge.createMany({ data: [charge], skipDuplicates: true }),
  );
}
