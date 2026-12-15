import type { LocalComputerResources } from "@rakazo/contracts";
import { DEFAULT_LOCAL_COMPUTER_RESOURCES, LocalComputerResourcesSchema } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";

type LocalResourcesDb = Pick<PrismaClient, "deploymentSettings" | "bot">;

const StoredLocalResources = LocalComputerResourcesSchema.nullable();

function storedResources(
  value: unknown,
  row: { table: string; column: string; id: string },
): LocalComputerResources | null {
  return readJsonColumn(StoredLocalResources, value, row, { fallback: null });
}

/**
 * The local computer resource settings that apply to a computer: the deployment defaults,
 * a dedicated bot's override, and the effective values. `configured` is false when neither
 * stored value is valid, so local environments keep their existing CPU and memory defaults.
 * Only a bot's own computer (scope "dedicated") keeps an override; Team and member computers
 * inherit the deployment defaults.
 */
export async function readLocalComputerResources(
  prisma: LocalResourcesDb,
  computer: { id: string; scope: string },
): Promise<{
  defaults: LocalComputerResources;
  override: LocalComputerResources | null;
  effective: LocalComputerResources;
  configured: boolean;
}> {
  const [settings, bot] = await Promise.all([
    prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { localResources: true },
    }),
    computer.scope === "dedicated"
      ? prisma.bot.findFirst({
          where: {
            computerId: computer.id,
            archivedAt: null,
            computer: { scope: "dedicated" },
          },
          select: { id: true, localResources: true },
        })
      : Promise.resolve(null),
  ]);
  const storedDefaults = storedResources(settings?.localResources ?? null, {
    table: "deployment_settings",
    column: "localResources",
    id: "default",
  });
  const defaults = storedDefaults ?? { ...DEFAULT_LOCAL_COMPUTER_RESOURCES };
  const override = bot
    ? storedResources(bot.localResources, {
        table: "bots",
        column: "localResources",
        id: bot.id,
      })
    : null;
  return {
    defaults,
    override,
    effective: override ?? defaults,
    configured: storedDefaults !== null || override !== null,
  };
}
