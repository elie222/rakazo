import type { SecretStore } from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { GUEST_ROLE, modelCredentialProviderFilter, organizationForMember } from "@rakazo/db";
import { approvedModelCreditOffering, modelCreditOfferings } from "../model-credits/offerings.js";
import { availableModelCreditOfferings } from "../model-credits/routing.js";
import type { CatalogReads } from "../runtime/pi/models/pi-live-catalog.js";
import { resolveDeploymentModel } from "./deployment-model.js";

/**
 * A server key is available only to a funded organization and only for its configured provider.
 * A personal connection takes precedence over hosted credits in every funding mode.
 */
export async function hasHostedModelCredits(
  prisma: Prisma.TransactionClient,
  scope: { userId: string; spaceId: string },
  provider: string,
  allowPersonal = false,
): Promise<boolean> {
  const deployment = resolveDeploymentModel();
  if (
    !deployment.configured ||
    (modelCreditOfferings()
      ? !modelCreditOfferings()!.offerings.some((entry) => entry.provider === provider)
      : deployment.provider !== provider)
  )
    return false;
  const space = await prisma.space.findFirst({
    where: {
      id: scope.spaceId,
      organization: { members: { some: { userId: scope.userId, role: { not: GUEST_ROLE } } } },
    },
    select: {
      organization: { select: { modelCredits: { select: { mode: true, balanceMicros: true } } } },
    },
  });
  // A guest in someone's shared Space is paid for by their own organization.
  const guestPayer = space ? null : await organizationForMember(prisma, scope);
  const credits = space
    ? space.organization.modelCredits
    : guestPayer
      ? await prisma.modelCreditAccount.findUnique({
          where: { organizationId: guestPayer.organizationId },
          select: { mode: true, balanceMicros: true },
        })
      : null;
  if (credits?.mode !== "credits" && (!credits || credits.balanceMicros <= 0n)) return false;
  if (allowPersonal) return true;
  return !(await prisma.userModelCredential.findFirst({
    where: { userId: scope.userId, provider: modelCredentialProviderFilter(provider) },
    select: { id: true },
  }));
}

/** A saved credit route must still name the exact approved offering, even if BYOK exists. */
export async function validateCreditOfferingChoice(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
  scope: { userId: string; spaceId: string },
  provider: string,
  modelId: string,
  offeringId: string,
  reads?: CatalogReads,
) {
  return (
    approvedModelCreditOffering(provider, modelId)?.id === offeringId &&
    (await hasHostedModelCredits(prisma, scope, provider, true)) &&
    (await availableModelCreditOfferings(prisma, secrets, { offeringId, reads })).length > 0
  );
}
