import { totalmem } from "node:os";
import type { LocalComputerSizing } from "@rakazo/adapter-kit";
import { DEFAULT_LOCAL_COMPUTER_RESOURCES } from "@rakazo/contracts";
import { assertLocalComputerMemoryAvailable, readLocalComputerResources } from "@rakazo/db";
import type { ComputerLifecycleDeps } from "./computer-replacement.js";
import { sandboxKindCapabilities, sandboxKindsWhere } from "./sandbox/sandbox-kind-capabilities.js";

type CapacityDeps = Pick<ComputerLifecycleDeps, "prisma" | "sandbox" | "hostMemoryBytes">;

interface ComputerStartCapacityTarget {
  id: string;
  scope: string;
  kind: string;
  homeKey: string;
}

interface ResolvedComputerStartCapacity {
  provisionKind: string;
  localKind: boolean;
  localResources?: Awaited<ReturnType<typeof readLocalComputerResources>>;
  configuredSizing?: LocalComputerSizing;
  requestedMemoryGb?: number;
  legacyMemoryGb?: number;
  assertMemory: () => Promise<void>;
}

/**
 * Resolves the kind provision() will produce and, for a provider that offers local resources, the
 * memory one start must reserve. One resolution serves lifecycle checks, launch checks and the
 * API preflight before a destructive restart.
 */
export async function resolveComputerStartCapacity(
  deps: CapacityDeps,
  computer: ComputerStartCapacityTarget,
  options: { offeredKind?: string } = {},
): Promise<ResolvedComputerStartCapacity> {
  const offeredKind =
    "offeredKind" in options
      ? options.offeredKind
      : await deps.sandbox.provisionKind?.(computer.homeKey);
  const descriptor = deps.sandbox.describe?.();
  const provisionKind = offeredKind ?? descriptor?.id ?? computer.kind;
  const localKind = sandboxKindCapabilities(provisionKind).localResources === true;
  if (!localKind) return { provisionKind, localKind: false, assertMemory: async () => undefined };
  // Only a local provider declares the sizing its own environment defaults to.
  const providerSizing = descriptor?.capabilities?.localSizing;
  const localResources = await readLocalComputerResources(deps.prisma, computer, providerSizing);
  const configuredSizing = localResources.configured
    ? { memoryGb: localResources.effective.memoryGb, cpus: localResources.effective.cpus }
    : undefined;
  // Even an unconfigured local VM runs at the provider's defaults, so reserve that effective size.
  const requestedMemoryGb = Math.ceil(localResources.effective.memoryGb);
  // Older active rows have no recorded allocation; they were created with the provider's sizing.
  const legacyMemoryGb = Math.ceil(
    providerSizing?.memoryGb ?? DEFAULT_LOCAL_COMPUTER_RESOURCES.memoryGb,
  );
  const assertMemory = async () => {
    await assertLocalComputerMemoryAvailable(deps.prisma, {
      computerId: computer.id,
      memoryGb: requestedMemoryGb,
      legacyMemoryGb,
      localKinds: sandboxKindsWhere((capabilities) => capabilities.localResources === true),
      hostMemoryBytes: deps.hostMemoryBytes ?? totalmem(),
    });
  };
  return {
    provisionKind,
    localKind,
    localResources,
    configuredSizing,
    requestedMemoryGb,
    legacyMemoryGb,
    assertMemory,
  };
}

/**
 * Refuses a computer start that would exceed the host's memory. Call before destroying or
 * replacing an existing local computer so a refused start leaves its current machine untouched.
 */
export async function assertComputerStartCapacity(
  deps: CapacityDeps,
  computer: ComputerStartCapacityTarget,
): Promise<void> {
  const { assertMemory } = await resolveComputerStartCapacity(deps, computer);
  await assertMemory();
}
