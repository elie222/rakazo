import type { BillingTrialCard } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { trialCardClaim } from "../../billing/blocked-trial-cards.js";
import type { AdminCommand } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";
import { adminBillingProvider } from "./billing-provider.js";

export const trialCardBackfillCommand: AdminCommand = {
  path: ["billing", "backfill-trial-cards"],
  usage: "[--confirm]",
  flags: ["confirm"],
  parse: (args, flags) =>
    args.length
      ? null
      : async ({ prisma, env }) => {
          const provider = adminBillingProvider(env);
          if (!provider?.listTrialCards)
            throw new AdminCommandError("Billing trial history is unavailable");
          const result = await backfillTrialCards(
            prisma,
            await provider.listTrialCards(),
            flags.confirm === true,
          );
          return {
            text: `${result.cards} distinct trial cards. ${result.missing} missing fingerprints. ${result.unmatched} unmatched trials. ${result.dryRun ? "Preview only." : `${result.inserted} new claims.`}`,
            json: result,
          };
        },
};

export async function backfillTrialCards(
  prisma: PrismaClient,
  trials: readonly BillingTrialCard[],
  confirm: boolean,
) {
  // A provider account can also bill unrelated products. Only import known customers.
  const accounts = await prisma.billingAccount.findMany({ select: { customerId: true } });
  const known = new Set(accounts.map((a) => a.customerId));
  const cards = new Map<string, ReturnType<typeof trialCardClaim>>();
  let missing = 0,
    unmatched = 0;
  for (const { customerId, subscriptionId, fingerprint } of trials) {
    if (!known.has(customerId)) {
      unmatched++;
      continue;
    }
    if (!fingerprint) {
      missing++;
      continue;
    }
    const claim = trialCardClaim(fingerprint, customerId, subscriptionId);
    cards.set(claim.cardDigest, claim);
  }
  const inserted =
    confirm && cards.size
      ? (
          await prisma.trialCardClaim.createMany({
            data: [...cards.values()],
            skipDuplicates: true,
          })
        ).count
      : 0;
  return { dryRun: !confirm, cards: cards.size, missing, unmatched, inserted };
}
