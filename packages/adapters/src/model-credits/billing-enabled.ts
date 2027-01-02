import type { PrismaClient } from "@rakazo/db";

export async function modelCreditBillingEnabled(deps: {
  prisma: Pick<PrismaClient, "deploymentSettings">;
  billingEnabled?: boolean;
}): Promise<boolean> {
  if (deps.billingEnabled !== undefined) return deps.billingEnabled;
  return (
    (
      await deps.prisma.deploymentSettings.findUnique({
        where: { id: "default" },
        select: { modelCreditsEnabled: true },
      })
    )?.modelCreditsEnabled === true
  );
}
