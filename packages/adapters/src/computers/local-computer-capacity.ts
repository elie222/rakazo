import { totalmem } from "node:os";
import type { LocalComputerSizing } from "@rakazo/adapter-kit";
import { COMPUTER_HOST_SWITCH_ERROR, DEFAULT_LOCAL_COMPUTER_RESOURCES } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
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
    /** Raises a start's reservation to `memoryGb`, then checks it. False if the claim was lost. */
    reserveMemory: (
      claim: Prisma.ComputerWhereInput & { updatedAt: Date },
      memoryGb: number,
    ) => Promise<boolean>;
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
      deps.sandbox.describe?.("primary").capabilities?.localSizing?.memoryGb,
    ),
  };
}

/**
 * Resolves the kind provision() will produce and, for a provider that offers local resources, the
 * memory one start must reserve. One resolution serves lifecycle checks, launch checks and the
 * preflight before retiring a guest.
 */
export async function resolveComputerStartCapacity(
  deps: CapacityDeps,
  computer: ComputerStartCapacityTarget,
  offeredKind: string | undefined,
): Promise<ResolvedComputerStartCapacity> {
  const provisionKind = offeredKind ?? deps.sandbox.describe?.().id ?? computer.kind;
  if (sandboxKindCapabilities(provisionKind).localResources !== true) return { provisionKind };
  // Only the local primary declares the sizing its own environment defaults to.
  const providerSizing = deps.sandbox.describe?.("primary").capabilities?.localSizing;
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
  const assertMemory = (memoryGb = requestedMemoryGb) =>
    assertLocalComputerMemoryAvailable(deps.prisma, {
      computerId: computer.id,
      memoryGb,
      legacyMemoryGb,
      localKinds: sandboxKindsWhere((capabilities) => capabilities.localResources === true),
      hostMemoryBytes: deps.hostMemoryBytes ?? totalmem(),
    });
  return {
    provisionKind,
    local: {
      autoRecovery: localResources.effective.autoRecovery,
      configuredSizing,
      requestedMemoryGb,
      legacyMemoryGb,
      assertMemory: () => assertMemory(),
      reserveMemory: async (claim, memoryGb) => {
        const reserved = await deps.prisma.computer.updateMany({
          where: claim,
          data: { localMemoryGb: Math.ceil(memoryGb), updatedAt: claim.updatedAt },
        });
        if (reserved.count !== 1) return false;
        await assertMemory(memoryGb);
        return true;
      },
    },
  };
}
