import { mkdir } from "node:fs/promises";
import type { AdapterContext, ComputerRef, SandboxProvider } from "@rakazo/adapter-kit";
import {
  computerControlExpireJobKey,
  machineCleanupJobKey,
  SandboxAllowanceUsedError,
  SandboxProvisionCleanupError,
  SandboxRateLimitError,
  SandboxSizeUnavailableError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { COMPUTER_RECOVERY_REQUIRED_ERROR } from "@rakazo/contracts";
import { abortableDelay, isAbortError, isRetryableError, pollUntil } from "@rakazo/core";
import { parseScreenLeaseId } from "@rakazo/core/node/screen-lease";
import type { PrismaClient } from "@rakazo/db";
import {
  computerServesBot,
  deploymentModelChangesScope,
  parseComputerMode,
  planComputerStart,
  recordComputerRunStart,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { configureComputerBrowser } from "../browser/computer-browser-install.js";
import { LocalAgentHomeStore, resolveAgentHomePath } from "../storage/home.js";
import { ObjectAgentHomeStore, unwrapObjectAgentHomeStore } from "../storage/home-object-store.js";
import { RemoteDiskAgentHomeStore } from "../storage/home-remote-disk.js";
import {
  BOOT_CLAIM_STALE_MS,
  ComputerBusyError,
  hasLiveForeignRunLease,
  heldByNobodyElse,
  isAbandonedLifecycleClaim,
  isLiveSuspending,
  keepBootClaim,
} from "./computer-execution-lease.js";
import {
  damageRecovery,
  destroyLostClaimLocalVm,
  failedProvision,
  needsWorkspaceRestore,
  provisionRollback,
} from "./computer-recovery.js";

import type {
  ComputerLifecycleDeps,
  ComputerReplaceMode,
  ComputerUpdateProgress,
} from "./computer-replacement.js";
import { retireComputer } from "./computer-replacement.js";
import { announceComputerStatus } from "./computer-status-events.js";
import {
  ensureComputerWorkspaceLayout,
  removeDeletedBotWorkspaces,
  restoreComputerWorkspace,
} from "./computer-workspace.js";
import { blockedHostSwitch, resolveComputerStartCapacity } from "./local-computer-capacity.js";
import { sandboxAllowanceUsedUp } from "./sandbox/sandbox-allowance.js";
import {
  isSandboxDamagedError,
  isSandboxPausedError,
  isSandboxUnsafeStopError,
} from "./sandbox/sandbox-errors.js";
import { sandboxKindCapabilities } from "./sandbox/sandbox-kind-capabilities.js";
import {
  controlExpiryContext,
  endTeachingWithLease,
  expireComputerControl,
  hasActiveComputerControl,
  revokeOnResume,
  revokeScreenControl,
} from "./screens/computer-control.js";
import { toComputerRef } from "./screens/computer-support.js";

export {
  acquireComputerExecutionLease,
  acquireDedicatedScreenLeaseFence,
  ComputerBusyError,
  type ComputerExecutionLease,
  computerReplacementRuns,
  EXECUTION_LEASE_MS,
  hasForeignExecutionLease,
  holdComputerExecutionLeaseForTakeover,
  releaseComputerExecutionLease,
  renewComputerExecutionLease,
  screenLeaseIdForRun,
  waitForRunComputerLease,
} from "./computer-execution-lease.js";

export {
  type ComputerReplaceMode,
  ComputerSpaceDeletingError,
  rollbackSuspension,
} from "./computer-replacement.js";

const BOOT_WAIT_ATTEMPTS = 40;
const BOOT_WAIT_MS = 250;
const SUSPEND_WAIT_MS = 500;
const RUNNING_CHECK_RETRY_MS = [250, 750];
/**
 * A stop was not confirmed, or the system stayed damaged after its automatic recovery, so this
 * computer remains isolated until recovery.
 */
export class ComputerRecoveryRequiredError extends Error {
  constructor() {
    super(COMPUTER_RECOVERY_REQUIRED_ERROR);
    this.name = "ComputerRecoveryRequiredError";
  }
}

export { toComputerRef } from "./screens/computer-support.js";

/**
 * The owner's time zone and app language for the computer's clock and browser, so pages see the
 * account's instead of the server's. Unknown, or unreadable, leaves the provider's defaults: a
 * computer still starts without them.
 */
async function computerOwnerLocale(
  prisma: PrismaClient,
  userId: string,
): Promise<{ timezone?: string; language?: string }> {
  try {
    const owner = await prisma.user.findUnique({
      where: { id: userId },
      select: { timezone: true, locale: true },
    });
    return {
      ...(owner?.timezone ? { timezone: owner.timezone } : {}),
      ...(owner?.locale ? { language: owner.locale } : {}),
    };
  } catch (error) {
    getLogger().warn("computer.owner_locale_unavailable", { error });
    return {};
  }
}

export async function provisionComputer(
  deps: ComputerLifecycleDeps,
  computerId: string,
  context: AdapterContext,
  controlHolder: "bot" | "none" = "none",
  onProgress?: ComputerUpdateProgress,
): Promise<ComputerRef> {
  const started = performance.now();
  const timings = { providerReadyMs: 0, preparationMs: 0, restoreMs: 0 };
  const prepare = async (ref: ComputerRef) => {
    const start = performance.now();
    try {
      await deps.sandbox.prepare(ref, context);
    } finally {
      timings.preparationMs += Math.round(performance.now() - start);
    }
  };
  const log = getLogger().child({ "computer.id": computerId, "run.id": context.runId });
  const logProvisioned = (ref: ComputerRef, operation: "create" | "resume" | "reuse") =>
    log.info("computer.provisioned", {
      provider: ref.kind,
      operation,
      durationMs: Math.round(performance.now() - started),
      ...timings,
    });
  let existing = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
  // A refusal reaches the bot only as "Computer is busy", so the cause is logged here.
  const busy = (reason: string) => {
    log.warn("computer.busy", {
      reason,
      // As last read; a refused conditional claim means the row has since changed.
      "computer.observed_state": existing.state,
      "bot.id": context.botId,
      durationMs: Math.round(performance.now() - started),
    });
    return new ComputerBusyError();
  };
  // A run that needs the computer while it goes to sleep holds its execution lease, which turns
  // the sleep back after its checkpoint; past that point the stop finishes and the run resumes it.
  if (isLiveSuspending(existing)) {
    const settled = await waitForSuspendToSettle(deps.prisma, existing, context);
    if (!settled) throw busy("not_ready");
    context.signal.throwIfAborted();
    existing = settled;
  }
  if (existing.state === "quarantined") throw new ComputerRecoveryRequiredError();
  if (existing.maintenanceId && existing.maintenanceId !== context.operationId)
    throw busy("maintenance");
  let pendingRevoke: string | undefined;
  if (existing.controlLeaseId && !hasActiveComputerControl(existing)) {
    const leaseId = existing.controlLeaseId;
    try {
      if (revokeOnResume(existing)) pendingRevoke = leaseId;
      else await expireComputerControl(deps, existing.id, leaseId);
    } catch (error) {
      // Expiry fenced the lease, but a paused guest cannot revoke its input until resumed.
      if (!isSandboxPausedError(error)) throw error;
      pendingRevoke = leaseId;
    }
    existing = await deps.prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    if (
      pendingRevoke &&
      (existing.controlLeaseId !== pendingRevoke || existing.controlLeaseExpiresAt?.getTime() !== 0)
    )
      throw busy("control_changed");
    if (!pendingRevoke && existing.controlLeaseId && !hasActiveComputerControl(existing)) {
      throw new Error("computer control revocation is still in progress");
    }
  }
  const homePath = resolveAgentHomePath(deps.home, existing.homeKey, deps.dataDir ?? "./data");
  const { size, trial, browser } = await planComputerStart(deps.prisma, computerId);

  let observedStopped = false;
  // Re-provisioning a live computer enters booting and revokes its screen URLs.
  // A provider-confirmed live reference needs setup, not a new lifecycle claim.
  if (
    !pendingRevoke &&
    existing.state === "running" &&
    existing.providerRef &&
    !existing.restorePending &&
    deps.sandbox.isRunning
  ) {
    // The execution probe can renew the current provider deadline before reconnect.
    if (await sandboxAllowanceUsedUp(deps, existing)) throw new SandboxAllowanceUsedError();
    const ref: ComputerRef = {
      ...toComputerRef(existing),
      ownConnection: existing.ownConnection,
      startSize: size,
      trial,
    };
    const checking = performance.now();
    const running = await confirmedRunning(deps.sandbox, ref, context);
    timings.providerReadyMs += Math.round(performance.now() - checking);
    observedStopped = running === false;
    if (running === undefined && (browser || existing.hasOptionalBrowser)) {
      // Check before connect can wake the guest. A failed probe alone cannot authorize closing live tabs.
      observedStopped =
        (await bestEffort("check stopped computer", deps.sandbox.isStopped?.(ref, context))) ===
        true;
      context.signal.throwIfAborted();
    }
    if (running) {
      context.signal.throwIfAborted();
      const runningSince = existing.runningSince ?? new Date();
      const retained = await deps.prisma.computer.updateMany({
        where: {
          id: computerId,
          state: "running",
          providerRef: existing.providerRef,
          kind: existing.kind,
          screenGeneration: existing.screenGeneration,
          maintenanceId: existing.maintenanceId ?? null,
          ...(context.botId ? { AND: [computerServesBot(context.botId)] } : {}),
        },
        // A row activated by an older release has no clock yet; start it now.
        data: { updatedAt: new Date(), runningSince, lastForegroundAt: new Date() },
      });
      if (retained.count !== 1) throw busy("running_claim_lost");
      await recordComputerRunStart(deps.prisma, existing, runningSince);
      const damaged = await (async () => {
        await prepare(ref);
        await ensureComputerWorkspaceLayout(
          deps.sandbox,
          ref,
          parseComputerMode(existing.scope),
          context.botId,
          context,
        );
      })().then(
        () => false,
        (error: unknown) => {
          // Only the reconnect claim below can stop a damaged system back to its last good copy.
          if (!isSandboxDamagedError(error)) throw error;
          return true;
        },
      );
      if (!damaged) {
        logProvisioned(ref, "reuse");
        return ref;
      }
      context.signal.throwIfAborted();
    }
  }

  // A computer that bills starts only while its organization has allowance left this period.
  const offeredKind = await deps.sandbox.provisionKind?.(existing.homeKey);
  const startKind = offeredKind ?? existing.kind;
  const ownConnection = (await deps.sandbox.ownConnection?.(existing.homeKey)) ?? false;
  if (
    await sandboxAllowanceUsedUp(deps, {
      spaceId: existing.spaceId,
      kind: startKind,
      ownConnection,
    })
  )
    throw new SandboxAllowanceUsedError();

  // If we first observe abandoned "booting", remember that stamp before waiting. A concurrent
  // reclaim bumps updatedAt while state stays "booting"; fencing the claim on the pre-wait
  // stamp keeps those callers mutually exclusive. After the wait, a finished boot returns
  // "running" and takes the normal reconnect claim instead.
  //
  // Only reclaim stamps that were already older than an execution-lease TTL when we first
  // saw them. A fresher stamp means another caller may still be provisioning (dedicated and
  // lease-less boots can outlast the short boot-wait poll); stealing would double-provision
  // and roll back their sandbox. Live team boots with an execution lease are already blocked
  // by heldByNobodyElse; this guards the lease-less path (and expired-lease gaps).
  const reclaimStamp = existing.state === "booting" ? existing.updatedAt : null;
  const bootClaimIsStale = isAbandonedLifecycleClaim(reclaimStamp);
  const bootLease = context.screenLeaseId ? parseScreenLeaseId(context.screenLeaseId) : null;
  // Team runs can heartbeat while waiting to use the computer. Its execution leases, not
  // those worker leases, identify who may still be provisioning it.
  const usesTeamBootLease = existing.scope === "team" && bootLease !== null;
  // Idle stop does not refresh updatedAt while checkpointing or waiting on provider stop.
  // A live suspend can therefore age across the TTL during the ready wait; only reclaim
  // stamps that were already abandoned when we first saw them, matching booting reclaim.
  const suspendStamp = existing.state === "suspending" ? existing.updatedAt : null;
  const suspendClaimIsStale = suspendStamp !== null && isAbandonedLifecycleClaim(suspendStamp);
  // A fresh booting claim cannot be reclaimed, so fail without waiting.
  if (existing.state === "booting" && reclaimStamp !== null && !bootClaimIsStale) {
    throw busy("boot_in_progress");
  }
  if (
    existing.state === "booting" &&
    !usesTeamBootLease &&
    (await hasLiveForeignRunLease(deps.prisma, existing, context.runId))
  ) {
    throw busy("boot_by_live_run");
  }
  if ((existing.state === "booting" && !usesTeamBootLease) || existing.state === "suspending") {
    existing = await waitForComputerReady(deps.prisma, computerId, context);
  }
  // Team recovery uses the execution lease fence in the conditional claim below.
  // A waiting run's worker lease alone does not hold the computer.
  const staleSuspending =
    existing.state === "suspending" &&
    suspendClaimIsStale &&
    (existing.scope === "team" ||
      !(await hasLiveForeignRunLease(deps.prisma, existing, context.runId)));
  if (
    !staleSuspending &&
    !["running", "stopped", "suspended", "error", "booting"].includes(existing.state)
  ) {
    throw busy("not_ready");
  }
  // Waited for suspending (or similar) and landed on booting we never stamped: another
  // caller owns that boot. Do not adopt its updatedAt / previousRef and double-provision.
  if (existing.state === "booting" && reclaimStamp === null) {
    throw busy("boot_by_other");
  }
  // We came to reclaim abandoned booting; if another caller already activated, do not fall
  // through into reconnect (that would provision again under their providerRef).
  if (reclaimStamp !== null && existing.state === "running") {
    throw busy("started_by_other");
  }
  // Stamp age is only a lower bound. Dedicated / lease-less boots can provision longer than
  // BOOT_CLAIM_STALE_MS; a heartbeating foreign run lease means the holder is still alive.
  if (
    existing.state === "booting" &&
    reclaimStamp !== null &&
    !usesTeamBootLease &&
    (await hasLiveForeignRunLease(deps.prisma, existing, context.runId))
  ) {
    throw busy("reclaim_blocked_by_live_run");
  }

  if (existing.restoreRetryAt && existing.restoreRetryAt.getTime() > Date.now())
    throw busy("restore_backoff");
  const reconnecting =
    Boolean(existing.providerRef) &&
    (existing.state === "running" || existing.state === "suspending");
  // Providers that choose their kind at provision time may differ from the stored kind.
  // Offered kind is already read for the allowance check above.
  const { provisionKind, local } = await resolveComputerStartCapacity(deps, existing, offeredKind);
  const blocked = blockedHostSwitch(deps, existing, provisionKind);
  if (blocked && existing.state !== "booting") throw blocked.error;
  const provisionCapabilities = sandboxKindCapabilities(provisionKind);
  const autoRecovery = local?.autoRecovery !== false;
  const previousLocalMemoryGb = blocked?.memoryGb ?? existing.localMemoryGb ?? null;
  const memorySnapshot = (localMemoryGb: number | null) =>
    local || previousLocalMemoryGb !== null ? { localMemoryGb } : {};
  // A worker may have died while reconnecting, or cleanup may have failed on the last attempt.
  // Restoring the workspace says nothing about whether the provider reused the VM.
  const legacyMemoryGb =
    existing.providerRef && existing.kind === provisionKind ? local?.legacyMemoryGb : null;
  const heldMemoryGb =
    reconnecting || existing.state === "booting"
      ? (previousLocalMemoryGb ?? legacyMemoryGb ?? null)
      : existing.state === "error" || existing.state === "suspending"
        ? previousLocalMemoryGb
        : null;
  const guestMemoryGb = (ref: ComputerRef) =>
    heldMemoryGb !== null &&
    !ref.fresh &&
    !ref.started &&
    ref.providerRef === existing.providerRef &&
    ref.kind === existing.kind
      ? heldMemoryGb
      : (local?.requestedMemoryGb ?? null);
  // Reconnect can allocate a replacement too. Claim it before any provider call,
  // and compare the observed reference so a delayed caller cannot replace a winner.
  // An abandoned "booting" row is claimed only when no other live execution lease remains,
  // and only when we observed "booting" (never as an OR arm on a running/stopped claim).
  const previousRef = { providerRef: existing.providerRef, kind: existing.kind };
  // Reclaim "booting" only when we observed it. Always ORing a booting arm lets a second
  // caller match after the first claimed running/stopped/… → booting and double-provision.
  // Stale "suspending" uses the same stamp fence so two recoveries cannot both provision.
  const claimWhere =
    existing.state === "booting" || existing.state === "suspending"
      ? {
          state: existing.state,
          updatedAt: existing.state === "booting" ? reclaimStamp! : suspendStamp!,
          ...(existing.state === "suspending" ? previousRef : {}),
          ...heldByNobodyElse(bootLease),
        }
      : {
          state: existing.state,
          ...previousRef,
        };
  // Choose the claim stamp before writing so a concurrent reclaim cannot make us adopt its
  // updatedAt on a follow-up read (which would let our activation overwrite the newer owner).
  // Advance past the observed stamp even when Date.now() equals it (same ms or clock skew);
  // otherwise a booting self-transition would leave the CAS token unchanged and a second
  // worker that observed the same stamp could also claim and provision.
  const observedStamp = reclaimStamp ?? suspendStamp ?? existing.updatedAt;
  const claimStamp = new Date(Math.max(Date.now(), observedStamp.getTime() + 1));
  // Keep a live or uncertain guest's larger allocation reserved until the provider resolves reuse.
  const claimLocalMemoryGb = local
    ? Math.max(heldMemoryGb ?? 0, local.requestedMemoryGb)
    : heldMemoryGb;
  const claimed = await deps.prisma.computer.updateMany({
    where: {
      id: computerId,
      ...claimWhere,
      ...(pendingRevoke && { controlLeaseId: pendingRevoke, controlLeaseExpiresAt: new Date(0) }),
      // A start this one reclaims from may have marked its new machine since it was read.
      restorePending: existing.restorePending,
      restoreRetryAt: existing.restoreRetryAt,
      maintenanceId: existing.maintenanceId ?? null,
      ...(context.botId ? { AND: [computerServesBot(context.botId)] } : {}),
    },
    data: {
      // A fenced abandoned boot must become repairable even when this host cannot resume it.
      state: blocked ? "error" : "booting",
      updatedAt: claimStamp,
      ...(browser && !blocked ? { hasOptionalBrowser: true } : {}),
      ...memorySnapshot(claimLocalMemoryGb),
    },
  });
  if (claimed.count !== 1) throw busy("claim_lost");
  const signalReservation = () =>
    claimLocalMemoryGb !== null
      ? deps.events?.publishSpaceChange?.(deploymentModelChangesScope, "computerUpdates")
      : undefined;
  if (blocked) {
    await signalReservation();
    throw blocked.error;
  }
  let provisioned: ComputerRef | undefined;
  let lostBootClaim = false;
  let activationMayHaveCommitted = false;
  let recoverySpent = false;
  let incomplete = false;
  let browserSetupPending = false;
  let oldGuestGone = false;
  let checkingMemory = heldMemoryGb === null && !reconnecting && local !== undefined;
  try {
    await signalReservation();
    if (checkingMemory) await local?.assertMemory();
    checkingMemory = false;
    // A computer that mounts the server's home boots on the object store's cached copy, so that
    // copy must hold the stored revision before provision. The kind is the one provision will
    // produce; any other computer downloads the revision only if a replacement restores it below.
    // Only the reconnect of a computer that mounts it may find its live copy there.
    const cache = deps.home instanceof ObjectAgentHomeStore ? deps.home : undefined;
    const remoteDisk = deps.home instanceof RemoteDiskAgentHomeStore ? deps.home : undefined;
    const objectCache = unwrapObjectAgentHomeStore(deps.home);
    // Once this start holds the claim and before anything recreates the folder, so a deleted
    // cache comes back downloaded, never as an empty folder taken for the stored revision.
    await objectCache?.forgetMissingCache(existing.homeKey);
    const hydrated =
      (cache !== undefined || remoteDisk !== undefined) &&
      provisionCapabilities.serverHomeMount === "always";
    if (hydrated) {
      const mount =
        reconnecting && sandboxKindCapabilities(existing.kind).serverHomeMount === "always"
          ? "reconnect"
          : "fresh";
      if (cache) await cache.hydrate(existing.homeKey, { mount });
      else if (remoteDisk) await remoteDisk.hydrate(existing.homeKey, context, { mount });
    }
    await mkdir(homePath, { recursive: true });
    await onProgress?.("recreating");
    const owner = await computerOwnerLocale(deps.prisma, existing.userId);
    const markIncomplete = async () => {
      incomplete = true;
      const claim = await deps.prisma.computer.updateMany({
        where: bootClaim,
        data: { restorePending: true, updatedAt: bootClaim.updatedAt },
      });
      if (claim.count !== 1) throw busy("restore_claim_lost");
    };
    const provisionAt = (startSize: ComputerSize | undefined, useTrial = trial) =>
      getLogger().withContext(
        { "computer.id": computerId, "run.id": context.runId, previousState: existing.state },
        () =>
          deps.sandbox.provision(
            {
              botId: existing.homeKey,
              homePath,
              providerRef: existing.providerRef ?? undefined,
              providerKind: existing.kind,
              expectedProvisionKind: provisionKind,
              // A save from an older release has no time; the provider keeps its own state then.
              savedAt:
                existing.homeRevision === "empty"
                  ? undefined
                  : (existing.homeRevisionAt ?? undefined),
              ...(!reconnecting &&
              existing.providerRef &&
              existing.homeRevisionAt &&
              !existing.restoreRetryAt &&
              deps.home instanceof LocalAgentHomeStore &&
              !remoteDisk
                ? { beginWorkspaceRestore: markIncomplete }
                : {}),
              size: startSize,
              ...(useTrial ? { trial: true } : {}),
              ...owner,
              ...(local?.configuredSizing ? { localResources: local.configuredSizing } : {}),
              ...((heldMemoryGb !== null || reconnecting) && local
                ? {
                    beforeLocalVmCreate: async () => {
                      oldGuestGone = true;
                      await local.assertMemory();
                    },
                  }
                : {}),
            },
            context,
          ),
      );
    const requestMachine = async () => {
      const start = performance.now();
      try {
        return await provisionAt(size, trial);
      } catch (error) {
        // A provider that cannot move the computer to the plan's size starts it at the size it has.
        if (!(error instanceof SandboxSizeUnavailableError)) throw error;
        log.warn("computer.size_unavailable", { size, reason: error.reason });
        return await provisionAt(undefined, false);
      } finally {
        timings.providerReadyMs += Math.round(performance.now() - start);
      }
    };
    const provision = async () => {
      const machine = await requestMachine();
      // Keep a returned machine for fenced rollback even if renewing its claim throws.
      provisioned = machine;
      // A slow provider may have returned the same guest a successor has already resumed.
      if (isAbandonedLifecycleClaim(bootClaim.updatedAt) && !(await renewBootClaim())) {
        lostBootClaim = true;
        throw busy("boot_claim_lost");
      }
      return machine;
    };
    // A new machine under the stored name, or any machine of a reclaimed boot, is incomplete until
    // restored. Mark it as soon as the provider returns it, so a start that fails or dies after that
    // point leaves the row marked; a failed start records the mark even if this write did not land.
    const markReplacement = async (next: ComputerRef) => {
      if (
        reclaimStamp === null &&
        (next.fresh !== true ||
          next.providerRef !== existing.providerRef ||
          next.kind !== existing.kind)
      )
        return;
      await markIncomplete();
    };
    // Damage can surface in any setup command, not only in prepare, so all of setup is retried.
    const setUp = async (current: ComputerRef) => {
      await prepare(current);
      // Provision chooses its kind again, so a host change since the check above can mount a
      // cache that was not brought up to date. Failing rolls this computer back; the next start
      // downloads.
      if (
        (cache || remoteDisk) &&
        !hydrated &&
        sandboxKindCapabilities(current.kind).serverHomeMount === "always"
      )
        throw new Error("Computer host changed while it was starting");
      const restores =
        incomplete || needsWorkspaceRestore(existing, current, reclaimStamp !== null);
      if (restores) {
        await onProgress?.("restoring");
        // A multi-gigabyte restore can outlive the initial boot claim.
        if (
          Date.now() - bootClaim.updatedAt.getTime() > BOOT_CLAIM_STALE_MS / 2 &&
          !(await renewBootClaim())
        )
          throw busy("restore_claim_lost");
        const finished = new AbortController();
        const lost = new AbortController();
        const renewing = keepBootClaim(renewBootClaim, finished.signal, lost);
        restoring = true;
        const restoreStarted = performance.now();
        try {
          await getLogger().withContext(
            { "computer.id": computerId, "run.id": context.runId },
            () =>
              restoreComputerWorkspace(deps.home, deps.sandbox, existing.homeKey, current, {
                ...context,
                signal: anySignal([context.signal, lost.signal]),
              }),
          );
          restoring = false;
        } finally {
          timings.restoreMs += Math.round(performance.now() - restoreStarted);
          finished.abort();
          await renewing;
        }
        lost.signal.throwIfAborted();
      }
      await onProgress?.("reconnecting");
      await ensureComputerWorkspaceLayout(
        deps.sandbox,
        current,
        parseComputerMode(existing.scope),
        context.botId,
        context,
      );
      return restores;
    };
    let ref = await provision();
    if (
      pendingRevoke &&
      !ref.fresh &&
      existing.providerRef === ref.providerRef &&
      existing.kind === ref.kind
    ) {
      await revokeScreenControl(deps, existing, controlExpiryContext(existing), pendingRevoke, {
        clearGoneRef: false,
      });
    }
    // The account may have disconnected its own connection since the allowance check above.
    if (
      ownConnection &&
      ref.ownConnection !== true &&
      (await sandboxAllowanceUsedUp(deps, {
        spaceId: existing.spaceId,
        kind: ref.kind,
        ownConnection: false,
      }))
    )
      throw new SandboxAllowanceUsedError();
    await markReplacement(ref);
    let replacement: boolean;
    try {
      replacement = await setUp(ref);
    } catch (error) {
      if (!isSandboxDamagedError(error)) throw error;
      const recovery = damageRecovery(existing, ref);
      // Don't stop a live guest on rollback when its owner disabled automatic recovery.
      if (!autoRecovery && reconnecting && !ref.fresh) throw error;
      if (!autoRecovery || recovery === "quarantine") {
        recoverySpent = true;
        throw error;
      }
      // A replacement local VM needs its memory reserved before the damaged machine is removed.
      if (local) await local.assertMemory();
      if (!(await claimAutoRecovery(deps.prisma, existing, claimStamp))) {
        recoverySpent = true;
        throw error;
      }
      // Stopping keeps the provider's last good copy of a system that can no longer run anything,
      // and starting again resumes it, or replaces it from the saved workspace when that is newer.
      log.warn("computer.auto_recover", { provider: ref.kind, step: "stop", error });
      try {
        // A computer this call just created holds nothing yet; make another rather than leave
        // it behind while starting again would create a second one.
        if (recovery === "destroy")
          await deps.sandbox.destroy(ref, context, { discardUnsaved: true });
        else await deps.sandbox.stop(ref, context, { discardUnsaved: true });
        if (local) {
          oldGuestGone = true;
          provisioned = undefined;
        }
        ref = await provision();
        await markReplacement(ref);
        replacement = await setUp(ref);
      } catch (failure) {
        log.warn("computer.auto_recover", { provider: ref.kind, step: "failed", error: failure });
        // Only damage that outlived the recovery parks the computer; any other failure on the
        // way, such as a provider outage, is reported as itself and the next start tries again.
        recoverySpent = isSandboxDamagedError(failure);
        throw failure;
      }
      log.warn("computer.auto_recover", {
        provider: ref.kind,
        step: "recovered",
        operation: ref.fresh ? "replaced" : "resumed",
      });
    }
    // Bots deleted while this computer was not running could not remove their folders then.
    // Skip only plain reconnects; a provider may start or replace the computer during one.
    const startedComputer = !reconnecting || replacement || ref.started === true;
    // Some providers resume in connect() without reporting started on the returned reference.
    const applyBrowser =
      (startedComputer || observedStopped) && (browser || existing.hasOptionalBrowser);
    if (applyBrowser) {
      browserSetupPending = true;
      // Reserve time for cleanup and activation before another caller can reclaim this boot.
      const remaining = bootClaim.updatedAt.getTime() + BOOT_CLAIM_STALE_MS - Date.now() - 30_000;
      await configureComputerBrowser(deps.sandbox, ref, browser, context, remaining);
      browserSetupPending = false;
    }
    if (existing.scope === "team" && startedComputer) {
      await removeDeletedBotWorkspaces(deps, ref, existing.spaceId, context).catch((error) => {
        // The run's cancellation cut it short; the next boot retries the cleanup.
        if (context.signal.aborted && isCancellation(error, context.signal)) return;
        getLogger().error("team bot folder cleanup", error);
      });
    }
    const activeControl = hasActiveComputerControl(existing);
    // A reconnect to a computer that stayed up continues its stretch; any start begins one.
    const continued =
      existing.state === "running" && existing.runningSince && !ref.started && !replacement;
    const runningSince = continued ? existing.runningSince! : new Date();
    // Set the rate at the start of a stretch. If the provider cannot confirm size then, use
    // Standard for that stretch. Reconnects preserve both the rate and the active-lifetime clock.
    const usageSize =
      ref.size ?? (sandboxKindCapabilities(ref.kind).sizedUsage ? "standard" : null);
    const sizing =
      !continued && usageSize ? { runningSize: usageSize, runningSizeSince: runningSince } : {};
    // One write stores the machine and leaves "booting", and the same transaction drops the
    // record that would delete the machine later: from here the computer answers for it.
    // A database error can leave the transaction outcome unknown.
    activationMayHaveCommitted = true;
    const activated = await deps.prisma.$transaction(async (tx) => {
      const stored = await tx.computer.updateMany({
        where: {
          ...bootClaim,
          ...(context.botId ? { AND: [computerServesBot(context.botId)] } : {}),
        },
        data: {
          state: "running",
          ...(applyBrowser && !browser ? { hasOptionalBrowser: false } : {}),
          providerRef: ref.providerRef,
          kind: ref.kind,
          ownConnection: ref.ownConnection === true,
          restorePending: false,
          restoreRetryAt: null,
          runningSince,
          lastForegroundAt: new Date(),
          ...(!continued ? { awakeUntil: null } : {}),
          ...sizing,
          ...memorySnapshot(guestMemoryGb(ref)),
          ...(!reconnecting || pendingRevoke
            ? {
                controlHolder: activeControl ? "user" : controlHolder,
                ...(!activeControl
                  ? {
                      controlLeaseId: null,
                      controlUserId: null,
                      controlLeaseExpiresAt: null,
                      controlBotId: null,
                    }
                  : {}),
              }
            : {}),
        },
      });
      if (stored.count === 1) {
        await deps.jobs.cancelIn(tx, machineCleanupJobKey(ref.kind, ref.providerRef));
        if (pendingRevoke)
          await deps.jobs.cancelIn(tx, computerControlExpireJobKey(computerId, pendingRevoke));
      }
      return stored;
    });
    if (activated.count !== 1) {
      activationMayHaveCommitted = false;
      throw busy("activation_lost");
    }
    await signalReservation();
    if (context.runId && startedComputer) {
      await bestEffort(
        "announce running computer",
        announceComputerStatus(deps, existing, "running"),
      );
    }
    // A start clears a lapsed lease it found; the recording made under it ends with it.
    if ((!reconnecting || pendingRevoke) && !activeControl) {
      await endTeachingWithLease(deps, existing.spaceId, existing.controlLeaseId);
    }
    // A computer we believed running that the provider had to resume or replace was stopped
    // or lost at the provider without us.
    await recordComputerRunStart(
      deps.prisma,
      {
        ...existing,
        ...sizing,
        kind: ref.kind,
        providerRef: ref.providerRef,
        ownConnection: ref.ownConnection === true,
      },
      runningSince,
      existing.state === "running" ? "gone" : "reconciled",
    );
    logProvisioned(ref, replacement ? "create" : ref.started ? "resume" : "reuse");
    return { ...ref, startSize: size, ...(trial ? { trial: true } : {}) };
  } catch (error) {
    log.warn("computer.provision_failed", {
      ...timings,
      provider: existing.kind,
      durationMs: Math.round(performance.now() - started),
      error,
    });
    // Provision can fail before returning a reference, after the provider tried to remove the VM.
    const cleanup = error instanceof SandboxProvisionCleanupError ? error : undefined;
    // The one automatic recovery was spent or failed, so this machine waits for Recover.
    const damaged = recoverySpent && isSandboxDamagedError(error);
    const keepLive = reconnecting && !browserSetupPending;
    // A first start has no previous guest to displace. Park its partial download
    // on disk for the next attempt, keeping the cleanup job until the reference is stored.
    const retainForRetry =
      browserSetupPending &&
      !existing.providerRef &&
      provisioned?.fresh === true &&
      !isSandboxDamagedError(error);
    const rollback = cleanup ? undefined : provisionRollback(provisioned, keepLive, damaged);
    // Fence the provider side effects too. A stale failure must never stop the new owner's
    // guest, and a claim near expiry needs time to finish cleanup before another boot.
    if (rollback) {
      let renewed = false;
      try {
        renewed = !lostBootClaim && (await renewBootClaim());
      } finally {
        if (!renewed && !activationMayHaveCommitted && local)
          await destroyLostClaimLocalVm(deps.sandbox, rollback, existing.providerRef, context);
      }
      if (!renewed) throw error;
    }
    const rollbackError = rollback
      ? await rollbackProvisionedComputer(
          deps.sandbox,
          rollback,
          context,
          error,
          retainForRetry,
          renewBootClaim,
        )
      : undefined;
    const survivingGuest = cleanup?.ref ?? (rollbackError ? rollback : undefined);
    // A replacement local VM has no deferred cleanup job. The row must own its reference.
    const stillReconnecting =
      keepLive && !oldGuestGone && !cleanup && !(local && provisioned?.fresh);
    const { kept, releaseControl, data } = failedProvision(existing, {
      provisioned: cleanup?.ref ?? provisioned,
      reconnecting: stillReconnecting,
      pendingRevoke: Boolean(pendingRevoke),
      incomplete,
      damaged,
      unsafeStop: isSandboxUnsafeStopError(error) || isSandboxUnsafeStopError(rollbackError),
      rollbackFailed: Boolean(survivingGuest),
      retainForRetry,
      reclaimed: reclaimStamp !== null,
    });
    // An unanswered lookup cannot release the old reservation. Confirmed removal can.
    const failedMemoryGb = survivingGuest
      ? guestMemoryGb(survivingGuest)
      : rollback || oldGuestGone
        ? null
        : heldMemoryGb;
    const refusedStart = checkingMemory || (!provisioned && error instanceof ComputerBusyError);
    const rollbackData = {
      ...data,
      ...(refusedStart && (existing.state === "stopped" || existing.state === "suspended")
        ? { state: existing.state }
        : {}),
      // Rolling back a remote replacement leaves the original local VM running.
      ...memorySnapshot(data.state === "running" ? heldMemoryGb : failedMemoryGb),
    };
    let released = false;
    try {
      await deps.prisma.$transaction(async (tx) => {
        const recorded = await tx.computer.updateMany({
          where: {
            id: computerId,
            state: "booting",
            updatedAt: claimStamp,
            ...previousRef,
            maintenanceId: existing.maintenanceId ?? null,
          },
          data: rollbackData,
        });
        released = releaseControl && recorded.count === 1;
        // Stored, so its record goes too. One this write did not store keeps its record.
        if (kept && recorded.count === 1)
          await deps.jobs.cancelIn(tx, machineCleanupJobKey(kept.kind, kept.providerRef));
      });
    } catch (recordError) {
      throw new AggregateError(
        [error, ...(rollbackError ? [rollbackError] : []), recordError],
        "Computer provisioning failed and its failure could not be recorded",
      );
    }
    await signalReservation();
    if (released)
      await bestEffort(
        "teaching recording of a damaged computer",
        endTeachingWithLease(deps, existing.spaceId, existing.controlLeaseId),
      );
    if (rollbackError) {
      // The provider was still down for the cleanup, which adds nothing to why the start failed.
      if (
        rollbackError instanceof SandboxUnresponsiveError ||
        rollbackError instanceof SandboxUnavailableError ||
        rollbackError instanceof SandboxRateLimitError
      ) {
        log.warn("computer.rollback_failed", { provider: provisioned?.kind, error: rollbackError });
        throw error;
      }
      throw new AggregateError(
        [error, rollbackError],
        "Computer provisioning failed and its sandbox could not be rolled back",
      );
    }
    throw error;
  }
}

/**
 * Whether the provider confirms this reference is running. A status it still cannot read after
 * short retries is not a confirmation, so the caller reconnects as it did before the check.
 */
async function confirmedRunning(
  sandbox: SandboxProvider,
  ref: ComputerRef,
  context: AdapterContext,
): Promise<boolean | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      const running = await sandbox.isRunning?.(ref, { ...context, forExecution: true });
      // Some status reads ignore the signal and answer after the run was cancelled.
      context.signal.throwIfAborted();
      return running;
    } catch (error) {
      context.signal.throwIfAborted();
      const wait = RUNNING_CHECK_RETRY_MS[attempt];
      if (wait === undefined || !isRetryableError(error)) {
        getLogger().warn("computer.running_check", { provider: ref.kind, error });
        return undefined;
      }
      await abortableDelay(wait, context.signal);
    }
  }
}

/**
 * Takes the one automatic recovery a damaged computer gets until a later save shows it works
 * again, so one that comes back damaged is not stopped and started on every use.
 */
async function claimAutoRecovery(
  prisma: PrismaClient,
  computer: { id: string; autoRecoveredAt: Date | null },
  claimStamp: Date,
): Promise<boolean> {
  const last = computer.autoRecoveredAt;
  const claimed = await prisma.computer.updateMany({
    where: { id: computer.id, state: "booting", updatedAt: claimStamp, autoRecoveredAt: last },
    data: { autoRecoveredAt: new Date(), updatedAt: claimStamp },
  });
  return claimed.count === 1;
}

async function waitForComputerReady(
  prisma: PrismaClient,
  computerId: string,
  context: AdapterContext,
) {
  for (let attempt = 0; attempt < BOOT_WAIT_ATTEMPTS; attempt += 1) {
    if (context.signal.aborted) {
      throw context.signal.reason ?? new Error("computer boot aborted");
    }
    const current = await prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
    if (current.state === "running" && current.providerRef) return current;
    if (current.state !== "booting" && current.state !== "suspending") return current;
    await new Promise((resolve) => setTimeout(resolve, BOOT_WAIT_MS));
  }
  return prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
}

/**
 * The row once a live suspend has finished or turned back, or null when its claim is abandoned
 * first. Writes that leave the claim in place, such as recording a save's revision or renewing
 * control, also move updatedAt, so only a state change ends the wait.
 */
async function waitForSuspendToSettle(
  prisma: PrismaClient,
  suspending: { id: string; updatedAt: Date },
  context: AdapterContext,
) {
  return pollUntil(
    async () => {
      const current = await prisma.computer.findUniqueOrThrow({ where: { id: suspending.id } });
      return current.state === "suspending" ? undefined : current;
    },
    {
      intervalMs: SUSPEND_WAIT_MS,
      timeoutMs: suspending.updatedAt.getTime() + BOOT_CLAIM_STALE_MS - Date.now(),
      signal: context.signal,
      onTimeout: () => null,
    },
  );
}

const ROLLBACK_TIMEOUT_MS = 30_000;

async function rollbackProvisionedComputer(
  sandbox: SandboxProvider,
  computer: ComputerRef,
  context: AdapterContext,
  cause: unknown,
  retainForRetry: boolean,
  renew: () => Promise<boolean>,
): Promise<unknown | undefined> {
  // Cancellation during provision must still allow cleanup.
  const finished = new AbortController();
  const lost = new AbortController();
  const signal = context.signal.aborted
    ? deadlineSignal(ROLLBACK_TIMEOUT_MS, lost.signal)
    : anySignal([context.signal, lost.signal]);
  const cleanupContext = { ...context, signal };
  const renewing = keepBootClaim(renew, finished.signal, lost);
  try {
    await sandbox.releaseScreen?.(computer, cleanupContext).catch(() => undefined);
    signal.throwIfAborted();
    if (computer.fresh && !retainForRetry) {
      if (isSandboxDamagedError(cause)) {
        await sandbox.destroy(computer, cleanupContext, { discardUnsaved: true });
      } else {
        await sandbox.destroy(computer, cleanupContext);
      }
    } else if (cause instanceof ComputerBusyError) {
      try {
        await sandbox.stop(computer, cleanupContext);
      } catch {
        signal.throwIfAborted();
        await sandbox.destroy(computer, cleanupContext);
      }
    } else {
      // Nothing on a damaged computer can be read, so only the provider's last good copy is left.
      if (isSandboxDamagedError(cause)) {
        await sandbox.stop(computer, cleanupContext, { discardUnsaved: true });
      } else {
        await sandbox.stop(computer, cleanupContext);
      }
    }
    return undefined;
  } catch (error) {
    return error;
  } finally {
    // Join an in-flight renewal before recording failure against the final stamp.
    finished.abort();
    await renewing;
  }
}

export async function replaceComputer(
  deps: ComputerLifecycleDeps,
  computerId: string,
  mode: ComputerReplaceMode,
  context: AdapterContext,
  controlHolder: "bot" | "none" = "none",
  onProgress?: ComputerUpdateProgress,
  options?: { handBackIdleTakeover?: boolean; requireAssignedBot?: boolean },
): Promise<ComputerRef> {
  await retireComputer(deps, computerId, mode, context, onProgress, options);
  return provisionComputer(deps, computerId, context, controlHolder, onProgress);
}

function isCancellation(error: unknown, signal: AbortSignal) {
  return (
    error === signal.reason ||
    isAbortError(error) ||
    (error instanceof Error && error.message === "command aborted")
  );
}
