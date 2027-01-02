import type { ByokTier } from "@rakazo/contracts";
import { ByokTierSchema } from "@rakazo/contracts";
import {
  activeFreeByokTier,
  byokTierName,
  FREE_BYOK_ACCOUNT_SELECT,
  hasBillingAccess,
  needsBillingPortal,
} from "@rakazo/db";
import { adminEmail } from "./account-target.js";
import type { AdminCommand, AdminContext } from "./admin-command.js";
import { createAndApplyAdminGrant } from "./admin-grant.js";

export const accessGrantCommand: AdminCommand = {
  path: ["access", "grant"],
  usage: `<email> <free-months> [${ByokTierSchema.options.join("|")}]`,
  flags: [],
  parse: ([address, months, requestedTier, ...extra]) => {
    const email = adminEmail(address);
    const freeMonths = /^\d{1,2}$/.test(months ?? "") ? Number(months) : 0;
    const tier = ByokTierSchema.safeParse(requestedTier).data;
    if (
      !email ||
      extra.length ||
      freeMonths < 1 ||
      freeMonths > 12 ||
      (requestedTier !== undefined && !tier)
    )
      return null;
    return (context) => grantAccess(context, email, freeMonths, tier);
  },
};

async function grantAccess(
  context: AdminContext,
  email: string,
  freeMonths: number,
  tier: ByokTier | undefined,
) {
  const { grant, organizationId } = await createAndApplyAdminGrant(
    context,
    email,
    { freeMonths },
    tier,
  );
  const organization = organizationId
    ? await context.prisma.organization.findUnique({
        where: { id: organizationId },
        select: {
          modelCredits: {
            select: { ...FREE_BYOK_ACCOUNT_SELECT, byokFreeUntil: true },
          },
          billing: { select: { status: true } },
        },
      })
    : null;
  const credits = organization?.modelCredits;
  const subscriptionStatus = organization?.billing?.status ?? null;
  const subscriptionTakesPrecedence =
    hasBillingAccess(subscriptionStatus) || needsBillingPortal(subscriptionStatus);
  const expiry = tier
    ? credits?.freeByokTiers.find((grant) => grant.tier === tier)?.expiresAt
    : credits?.byokFreeUntil;
  const freeUntil = expiry ?? null;
  const counting = tier
    ? activeFreeByokTier(credits, subscriptionStatus)?.tier === tier
    : credits?.mode === "byok" && !subscriptionTakesPrecedence;
  const plan = tier ? `Own-key ${byokTierName(tier)} plan` : "Own-key plan";
  const inactive = tier
    ? subscriptionTakesPrecedence
      ? " An existing subscription takes precedence."
      : credits?.mode !== "byok"
        ? " These benefits apply when using your own API key."
        : " A higher free tier currently applies."
    : " It counts only while the organization uses its own key without a subscription.";
  const text = freeUntil
    ? `${plan} free until ${freeUntil.toISOString()}.${counting ? "" : inactive}`
    : `${plan} grant saved. It applies the next time the account's owner opens billing.`;
  return {
    text,
    json: {
      grantId: grant.id,
      organizationId,
      freeUntil: freeUntil?.toISOString() ?? null,
      counting: Boolean(freeUntil) && counting,
      ...(tier && { tier }),
    },
  };
}
