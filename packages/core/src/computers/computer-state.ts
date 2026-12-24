import type { ComputerState } from "@rakazo/contracts";

/** No one holds the computer: the holder, its lease and whoever held it are all cleared. */
export const RELEASED_CONTROL = {
  controlHolder: "none",
  controlLeaseId: null,
  controlUserId: null,
  controlLeaseExpiresAt: null,
  controlBotId: null,
} as const;

/** End access now, keeping the lease and bot until resume can stop their guest processes. */
export function controlAfterPause(leaseId: string | null) {
  return leaseId
    ? { controlHolder: "none" as const, controlLeaseExpiresAt: new Date(0) }
    : RELEASED_CONTROL;
}

/**
 * The fields a stop writes. A `kept` machine still holds its disk with the provider, so the next
 * start resumes it; a `gone` one was destroyed or lost and the next start restores the saved home.
 * `keep` control leaves a person's lease for `expireComputerControl` to end, which also stops the
 * provider taking their input and continues a run waiting on them.
 */
export function stoppedComputer(options: {
  machine: "kept" | "gone";
  control: "release" | "keep";
}) {
  return {
    state: "stopped" satisfies ComputerState,
    runningSince: null,
    awakeUntil: null,
    lastForegroundAt: null,
    ...(options.machine === "gone" ? { providerRef: null } : {}),
    ...(options.control === "release" ? RELEASED_CONTROL : {}),
  };
}

/**
 * A person's control parked while an update reserves the computer: the holder reads "none" so
 * no bot or person can take it, while the lease and bot stay so the update can hand it back or
 * end it. Matches rows parked for `botId` and, when given, that lease.
 */
export function parkedControlWhere(parked: {
  botId?: string;
  leaseId?: string | null | { not: null };
}) {
  return {
    controlHolder: "none",
    ...(parked.botId !== undefined ? { controlBotId: parked.botId } : {}),
    ...(parked.leaseId !== undefined ? { controlLeaseId: parked.leaseId } : {}),
  } as const;
}

/** Parks a person's control for an update; see `parkedControlWhere`. */
export const PARKED_CONTROL = { controlHolder: "none" } as const;
