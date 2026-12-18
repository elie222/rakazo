import type { LocalComputerResources } from "@rakazo/contracts";
import {
  COMPUTER_MEMORY_LIMIT_ERROR,
  DEFAULT_LOCAL_COMPUTER_RESOURCES,
  LocalComputerResourcesSchema,
  localSizingAllowed,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { runAsSystem } from "../database/row-security.js";

type LocalResourcesDb = Pick<PrismaClient, "deploymentSettings" | "bot">;
type LocalMemoryDb = Pick<PrismaClient, "computer">;
type LocalComputerSizing = Pick<LocalComputerResources, "memoryGb" | "cpus">;

const ACTIVE_COMPUTER_STATES: readonly string[] = ["running", "booting", "suspending"];
const RESERVED_COMPUTER_STATES: readonly string[] = [
  "booting",
  "suspending",
  "error",
  "quarantined",
];

/** A local start can leave a reservation before the row records its new kind or provider ref. */
export function holdsLocalComputerMemory(
  computer: { state: string; localMemoryGb: number | null },
  localKind: boolean,
): boolean {
  return (
    (localKind && ACTIVE_COMPUTER_STATES.includes(computer.state)) ||
    (computer.localMemoryGb != null && RESERVED_COMPUTER_STATES.includes(computer.state))
  );
}

/** Match the reservations in holdsLocalComputerMemory across all Spaces. */
export function activeLocalComputerMemoryWhere(
  localKinds: readonly string[],
): Prisma.ComputerWhereInput {
  return {
    OR: [
      // Active rows with no memory snapshot charge the legacy memory by kind.
      { state: { in: [...ACTIVE_COMPUTER_STATES] }, kind: { in: [...localKinds] } },
      { state: { in: [...RESERVED_COMPUTER_STATES] }, localMemoryGb: { not: null } },
    ],
  };
}

/** One local VM's reservation in GB, rounded up from its snapshot or the legacy fallback. */
export function localComputerMemoryChargeGb(
  localMemoryGb: number | null,
  legacyMemoryGb?: number,
): number {
  return Math.ceil(localMemoryGb ?? legacyMemoryGb ?? DEFAULT_LOCAL_COMPUTER_RESOURCES.memoryGb);
}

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
        ...activeLocalComputerMemoryWhere(localKinds),
      },
      select: { localMemoryGb: true },
    }),
  );
  const allocatedGb = active.reduce(
    (total, computer) =>
      total + localComputerMemoryChargeGb(computer.localMemoryGb, legacyMemoryGb),
    0,
  );
  const hostMemoryGb = hostMemoryBytes / 1024 ** 3;
  if (allocatedGb + Math.ceil(memoryGb) >= hostMemoryGb)
    throw new ClientError("CONFLICT", COMPUTER_MEMORY_LIMIT_ERROR);
}

const StoredLocalResources = LocalComputerResourcesSchema.nullable();

function readStoredLocalResources(
  value: unknown,
  row: { table: string; column: string; id: string },
  sizing?: LocalComputerSizing,
): LocalComputerResources | null {
  const resources = readJsonColumn(StoredLocalResources, value, row, { fallback: null });
  return resources !== null && localSizingAllowed(resources, sizing) ? resources : null;
}

/** Deployment defaults, or built-in defaults with the provider's configured sizing. */
export function resolveLocalComputerDefaults(
  settings: { localResources: unknown } | null | undefined,
  sizing?: LocalComputerSizing,
): { defaults: LocalComputerResources; stored: LocalComputerResources | null } {
  const stored = readStoredLocalResources(
    settings?.localResources ?? null,
    {
      table: "deployment_settings",
      column: "localResources",
      id: "default",
    },
    sizing,
  );
  return { defaults: stored ?? { ...DEFAULT_LOCAL_COMPUTER_RESOURCES, ...sizing }, stored };
}

/** Only a bot's own computer (scope "dedicated") keeps a valid stored override. */
export function resolveLocalComputerOverride(
  scope: string,
  bot: { id: string; localResources: unknown } | null | undefined,
  sizing?: LocalComputerSizing,
): LocalComputerResources | null {
  return scope === "dedicated" && bot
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
}

/**
 * The local computer resource settings that apply to a computer: the deployment defaults,
 * a dedicated bot's override, and the effective values. `configured` is false when neither
 * stored value is valid, so local environments keep their existing CPU and memory defaults.
 * Without stored values, the fallback defaults use the provider's configured sizing.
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
  const { defaults, stored } = resolveLocalComputerDefaults(settings, sizing);
  const override = resolveLocalComputerOverride(computer.scope, bot, sizing);
  return {
    defaults,
    override,
    effective: override ?? defaults,
    configured: stored !== null || override !== null,
  };
}
