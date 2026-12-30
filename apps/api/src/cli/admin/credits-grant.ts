import { adminEmail } from "./account-target.js";
import type { AdminCommand, AdminContext } from "./admin-command.js";
import { createAndApplyAdminGrant } from "./admin-grant.js";

const MAX_CREDIT_CENTS = 100_000;

function parseDollarCents(value: string | undefined): number | null {
  if (!value || !/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
  const cents = Math.round(Number(value) * 100);
  return cents >= 1 && cents <= MAX_CREDIT_CENTS ? cents : null;
}

export const creditsGrantCommand: AdminCommand = {
  path: ["credits", "grant"],
  usage: "<email> <dollars>",
  flags: [],
  parse: ([address, dollars, ...extra]) => {
    const email = adminEmail(address);
    const creditCents = parseDollarCents(dollars);
    if (!email || creditCents === null || extra.length) return null;
    return (context) => grantCredits(context, email, creditCents);
  },
};

async function grantCredits(context: AdminContext, email: string, creditCents: number) {
  const { user, grant, applied, organizationId } = await createAndApplyAdminGrant(context, email, {
    creditCents,
  });
  const amount = `$${(creditCents / 100).toFixed(2)}`;
  const text = organizationId
    ? `${amount} credit applied to ${user.email} (${organizationId}).`
    : `${amount} credit grant saved for ${user.email}. It applies the next time the account's owner opens billing.`;
  return {
    text,
    json: {
      grantId: grant.id,
      email: user.email,
      creditCents,
      organizationId,
      appliedAt: applied.appliedAt?.toISOString() ?? null,
    },
  };
}
