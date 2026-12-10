import type { PrismaClient } from "../generated/prisma/client.js";

const DEPLOYMENT_SETTINGS_ID = "default";

type LocalComputerHost = "docker" | "this-mac";

type HostChoiceClient = Pick<PrismaClient, "$transaction" | "deploymentSettings">;

/**
 * Writes the desktop's computer choice. A plain save stores it once, so saving the same choice
 * again leaves the approval period where the trigger put it. A fresh native grant has to start a
 * new period even when the row already says `this-mac` (a revoke whose save failed leaves it that
 * way). Leaving and entering again in one transaction is the change the trigger already treats as
 * turning access on, and the row still ends on `this-mac`.
 */
export async function saveComputerHostChoice(
  prisma: HostChoiceClient,
  choice:
    | { computerHost: LocalComputerHost; newGrant?: false }
    | { computerHost: "this-mac"; newGrant: true },
): Promise<void> {
  if (choice.newGrant === true) {
    await prisma.$transaction(async (tx) => {
      await tx.deploymentSettings.updateMany({
        where: { id: DEPLOYMENT_SETTINGS_ID, computerHost: "this-mac" },
        data: { computerHost: null },
      });
      await tx.deploymentSettings.upsert({
        where: { id: DEPLOYMENT_SETTINGS_ID },
        create: { id: DEPLOYMENT_SETTINGS_ID, computerHost: "this-mac" },
        update: { computerHost: "this-mac" },
      });
    });
    return;
  }
  const { computerHost } = choice;
  await prisma.deploymentSettings.upsert({
    where: { id: DEPLOYMENT_SETTINGS_ID },
    create: { id: DEPLOYMENT_SETTINGS_ID, computerHost },
    update: { computerHost },
  });
}
