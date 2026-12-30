import { isOwnerRole, publishOrganizationChange } from "@rakazo/db";
import { applyAccessGrants, createAccessGrant } from "../../auth/access-grants.js";
import { adminEmail, findAdminAccount } from "./account-target.js";
import type { AdminCommand, AdminContext } from "./admin-command.js";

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

async function grantCredits(
  { prisma, realtime }: AdminContext,
  email: string,
  creditCents: number,
) {
  const user = await findAdminAccount(prisma, email);
  const grant = await createAccessGrant(prisma, null, { email: user.email, creditCents });
  const memberships = await prisma.member.findMany({
    where: { userId: user.id, role: { contains: "owner" } },
    select: { organizationId: true, role: true },
  });
  const owned = memberships.filter((member) => isOwnerRole(member.role));
  const onlyOrganizationId = owned.length === 1 ? owned[0]?.organizationId : undefined;
  if (onlyOrganizationId) {
    await applyAccessGrants(prisma, {
      userId: user.id,
      email: user.email,
      organizationId: onlyOrganizationId,
    });
  }
  const applied = await prisma.accessGrant.findUniqueOrThrow({
    where: { id: grant.id },
    select: { appliedAt: true, organizationId: true },
  });
  const organizationId = applied.appliedAt ? applied.organizationId : null;
  if (organizationId) {
    await publishOrganizationChange(prisma, realtime, organizationId, [], { waitForPublish: true });
  }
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
