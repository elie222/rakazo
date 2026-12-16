import type { LocalComputerResources } from "@rakazo/contracts";
import { DEFAULT_LOCAL_COMPUTER_RESOURCES, LocalComputerResourcesSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { runAsSystem } from "../database/row-security.js";

type LocalResourcesDb = Pick<PrismaClient, "deploymentSettings" | "bot">;
type LocalMemoryDb = Pick<PrismaClient, "computer">;

const ACTIVE_COMPUTER_STATES = ["running", "booting", "suspending"] as const;

/**
 * Refuses a local VM whose memory would meet or exceed the host's physical RAM together with
 * the other active local VMs. Reads only allocations across Spaces, never their owners.
 */
export async function assertLocalComputerMemoryAvailable(
  prisma: LocalMemoryDb,
  input: {
    computerId: string;
    memoryGb: number;
    localKinds: readonly string[];
    hostMemoryBytes: number;
  },
): Promise<void> {
  const { computerId, memoryGb, localKinds, hostMemoryBytes } = input;
  const active = await runAsSystem("check active local computer memory across spaces", () =>
    prisma.computer.findMany({
      where: {
        id: { not: computerId },
        state: { in: [...ACTIVE_COMPUTER_STATES] },
        OR: [
          { kind: { in: [...localKinds] } },
          // A booting row may still carry its old kind while its claim reserves local memory.
          { state: "booting", localMemoryGb: { not: null } },
        ],
      },
      select: { localMemoryGb: true },
    }),
  );
  const allocatedGb = active.reduce(
    (total, computer) =>
      total + (computer.localMemoryGb ?? DEFAULT_LOCAL_COMPUTER_RESOURCES.memoryGb),
    0,
  );
  const hostMemoryGb = hostMemoryBytes / 1024 ** 3;
  if (allocatedGb + memoryGb >= hostMemoryGb)
    throw new ClientError(
      "CONFLICT",
      "Local computers cannot use all of the host's memory. Stop another local computer or choose less memory.",
    );
}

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
