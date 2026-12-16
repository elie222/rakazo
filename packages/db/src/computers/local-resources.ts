import type { LocalComputerResources } from "@rakazo/contracts";
import {
  DEFAULT_LOCAL_COMPUTER_RESOURCES,
  LocalComputerResourcesSchema,
  localSizingAllowed,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { runAsSystem } from "../database/row-security.js";

type LocalResourcesDb = Pick<PrismaClient, "deploymentSettings" | "bot">;
type LocalMemoryDb = Pick<PrismaClient, "computer">;
type LocalComputerSizing = Pick<LocalComputerResources, "memoryGb" | "cpus">;

const ACTIVE_COMPUTER_STATES = ["running", "booting", "suspending"] as const;

/**
 * Refuses a local VM whose memory would meet or exceed the host's physical RAM together with
 * the other active local VMs. Active rows with no memory snapshot charge the legacy memory.
 * Reads only allocations across Spaces, never their owners.
 */
export async function assertLocalComputerMemoryAvailable(
  prisma: LocalMemoryDb,
  input: {
    computerId: string;
    memoryGb: number;
    legacyMemoryGb?: number;
    localKinds: readonly string[];
    hostMemoryBytes: number;
  },
): Promise<void> {
  const { computerId, memoryGb, legacyMemoryGb, localKinds, hostMemoryBytes } = input;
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
  const legacyGb = Math.ceil(legacyMemoryGb ?? DEFAULT_LOCAL_COMPUTER_RESOURCES.memoryGb);
  const allocatedGb = active.reduce(
    (total, computer) => total + Math.ceil(computer.localMemoryGb ?? legacyGb),
    0,
  );
  const hostMemoryGb = hostMemoryBytes / 1024 ** 3;
  if (allocatedGb + Math.ceil(memoryGb) >= hostMemoryGb)
    throw new ClientError(
      "CONFLICT",
      "Local computers cannot use all of the host's memory. Stop another local computer or choose less memory.",
    );
}

const StoredLocalResources = LocalComputerResourcesSchema.nullable();

export function readStoredLocalResources(
  value: unknown,
  row: { table: string; column: string; id: string },
  sizing?: LocalComputerSizing,
): LocalComputerResources | null {
  const resources = readJsonColumn(StoredLocalResources, value, row, { fallback: null });
  return resources !== null && localSizingAllowed(resources, sizing) ? resources : null;
}

/**
 * The local computer resource settings that apply to a computer: the deployment defaults,
 * a dedicated bot's override, and the effective values. `configured` is false when neither
 * stored value is valid, so local environments keep their existing CPU and memory defaults.
 * Without stored values, the fallback defaults use the provider's configured sizing. Only a
 * bot's own computer (scope "dedicated") keeps an override; Team and member computers inherit
 * the deployment defaults.
 */
export async function readLocalComputerResources(
  prisma: LocalResourcesDb,
  computer: { id: string; scope: string },
  sizing?: LocalComputerSizing,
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
  const storedDefaults = readStoredLocalResources(
    settings?.localResources ?? null,
    {
      table: "deployment_settings",
      column: "localResources",
      id: "default",
    },
    sizing,
  );
  const defaults = storedDefaults ?? { ...DEFAULT_LOCAL_COMPUTER_RESOURCES, ...sizing };
  const override = bot
    ? readStoredLocalResources(
        bot.localResources,
        {
          table: "bots",
          column: "localResources",
          id: bot.id,
        },
        sizing,
      )
    : null;
  return {
    defaults,
    override,
    effective: override ?? defaults,
    configured: storedDefaults !== null || override !== null,
  };
}
