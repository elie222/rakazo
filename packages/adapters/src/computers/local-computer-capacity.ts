import { totalmem } from "node:os";
import type { LocalComputerSizing } from "@rakazo/adapter-kit";
import { COMPUTER_HOST_SWITCH_ERROR, DEFAULT_LOCAL_COMPUTER_RESOURCES } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  assertLocalComputerMemoryAvailable,
  holdsLocalComputerMemory,
  localComputerMemoryChargeGb,
  readLocalComputerResources,
} from "@rakazo/db";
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
  local?: {
    autoRecovery: boolean;
    configuredSizing?: LocalComputerSizing;
    requestedMemoryGb: number;
    legacyMemoryGb: number;
    assertMemory: () => Promise<void>;
  };
}

/** A switch would overwrite the only handle that can save and stop the previous VM. */
export function blockedHostSwitch(
  deps: Pick<CapacityDeps, "sandbox">,
  computer: { state: string; kind: string; localMemoryGb: number | null },
  provisionKind: string,
) {
  if (sandboxKindCapabilities(provisionKind).localResources) return;
  const localKind = sandboxKindCapabilities(computer.kind).localResources === true;
  if (!holdsLocalComputerMemory(computer, localKind)) return;
  // A reclaimed legacy boot needs an explicit reservation once it leaves the active states.
  return {
    error: new ClientError("CONFLICT", COMPUTER_HOST_SWITCH_ERROR),
    memoryGb: localComputerMemoryChargeGb(
      computer.localMemoryGb,
      deps.sandbox.describe?.().capabilities?.localSizing?.memoryGb,
    ),
  };
}

/**
 * Resolves the kind provision() will produce and, for a provider that offers local resources, the
 * memory one start must reserve. One resolution serves lifecycle checks, launch checks and the
 * API preflight before a destructive restart.
 */
export async function resolveComputerStartCapacity(
  deps: CapacityDeps,
  computer: ComputerStartCapacityTarget,
  offeredKind: string | undefined,
): Promise<ResolvedComputerStartCapacity> {
  const descriptor = deps.sandbox.describe?.();
  const provisionKind = offeredKind ?? descriptor?.id ?? computer.kind;
  if (sandboxKindCapabilities(provisionKind).localResources !== true) return { provisionKind };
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
  return {
    provisionKind,
    local: {
      autoRecovery: localResources.effective.autoRecovery,
      configuredSizing,
      requestedMemoryGb,
      legacyMemoryGb,
      assertMemory: () =>
        assertLocalComputerMemoryAvailable(deps.prisma, {
          computerId: computer.id,
          memoryGb: requestedMemoryGb,
          legacyMemoryGb,
          localKinds: sandboxKindsWhere((capabilities) => capabilities.localResources === true),
          hostMemoryBytes: deps.hostMemoryBytes ?? totalmem(),
        }),
    },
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
  const { local } = await resolveComputerStartCapacity(
    deps,
    computer,
    await deps.sandbox.provisionKind?.(computer.homeKey),
  );
  await local?.assertMemory();
}
