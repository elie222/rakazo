import { totalmem } from "node:os";
import type { ComputerRef, LocalComputerSizing } from "@rakazo/adapter-kit";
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
    /** Checks the requested memory, or that of a guest that keeps its own size. */
    assertMemory: (memoryGb?: number) => Promise<void>;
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
  return {
    provisionKind,
    local: {
      autoRecovery: localResources.effective.autoRecovery,
      configuredSizing,
      requestedMemoryGb,
      legacyMemoryGb,
      assertMemory: (memoryGb = requestedMemoryGb) =>
        assertLocalComputerMemoryAvailable(deps.prisma, {
          computerId: computer.id,
          memoryGb,
          legacyMemoryGb,
          localKinds: sandboxKindsWhere((capabilities) => capabilities.localResources === true),
          hostMemoryBytes: deps.hostMemoryBytes ?? totalmem(),
        }),
    },
  };
}

/** The memory one start keeps reserved for a local VM, before and after the provider answers. */
export function localMemoryReservation(
  existing: {
    state: string;
    kind: string;
    providerRef: string | null;
    localMemoryGb?: number | null;
  },
  start: ResolvedComputerStartCapacity & {
    reconnecting: boolean;
    blocked: ReturnType<typeof blockedHostSwitch>;
  },
) {
  const { local, reconnecting } = start;
  const previousLocalMemoryGb = start.blocked?.memoryGb ?? existing.localMemoryGb ?? null;
  // A worker may have died while reconnecting, or cleanup may have failed on the last attempt.
  // Restoring the workspace says nothing about whether the provider reused the VM.
  const legacyMemoryGb = existing.kind === start.provisionKind ? local?.legacyMemoryGb : null;
  const heldMemoryGb =
    reconnecting || existing.state === "booting"
      ? (previousLocalMemoryGb ?? legacyMemoryGb ?? null)
      : existing.state === "error" || existing.state === "suspending"
        ? previousLocalMemoryGb
        : null;
  return {
    heldMemoryGb,
    // Keep a live or uncertain guest's larger allocation reserved until the provider resolves reuse.
    claimLocalMemoryGb: local ? Math.max(heldMemoryGb ?? 0, local.requestedMemoryGb) : heldMemoryGb,
    memorySnapshot: (localMemoryGb: number | null) =>
      local || previousLocalMemoryGb !== null ? { localMemoryGb } : {},
    guestMemoryGb: (ref: ComputerRef) => {
      // A machine keeps the memory it was created with, even one that was stopped and started again.
      if (ref.memoryGb !== undefined) return Math.ceil(ref.memoryGb);
      return heldMemoryGb !== null &&
        !ref.fresh &&
        !ref.started &&
        ref.providerRef === existing.providerRef &&
        ref.kind === existing.kind
        ? heldMemoryGb
        : (local?.requestedMemoryGb ?? null);
    },
  };
}
