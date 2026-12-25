import { mkdir } from "node:fs/promises";
import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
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
import { anySignal, isAbortError } from "@rakazo/core";
import { parseScreenLeaseId } from "@rakazo/core/node/screen-lease";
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
import { retainSaveLimitOnResume } from "./computer-disk.js";
import {
  BOOT_CLAIM_STALE_MS,
  ComputerBusyError,
  hasLiveForeignRunLease,
  heldByNobodyElse,
  isAbandonedLifecycleClaim,
  isLiveSuspending,
  keepBootClaim,
} from "./computer-execution-lease.js";
import { computerOwnerLocale } from "./computer-owner-locale.js";
import {
  confirmedRunning,
  waitForComputerReady,
  waitForSuspendToSettle,
} from "./computer-readiness.js";
import {
  ComputerRecoveryRequiredError,
  claimAutoRecovery,
  damageRecovery,
  destroyLostClaimLocalVm,
  failedProvision,
  holdsOnlyLocalCopy,
  needsOriginalDisk,
  needsWorkspaceRestore,
  provisionRollback,
  rollbackProvisionedComputer,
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
  homeIsMounted,
  removeDeletedBotWorkspaces,
  restoreComputerWorkspace,
} from "./computer-workspace.js";
import { blockedHostSwitch, resolveComputerStartCapacity } from "./local-computer-capacity.js";
import {
  assertComputerStartAllowance,
  sandboxAllowanceUsedUp,
} from "./sandbox/sandbox-allowance.js";
import {
  isSandboxDamagedError,
  isSandboxGoneError,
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
export { ComputerRecoveryRequiredError } from "./computer-recovery.js";
export {
  type ComputerReplaceMode,
  ComputerSpaceDeletingError,
  rollbackSuspension,
} from "./computer-replacement.js";
export { toComputerRef } from "./screens/computer-support.js";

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

  const { offeredKind, ownConnection } = await assertComputerStartAllowance(deps, existing);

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

  const reconnecting =
    Boolean(existing.providerRef) &&
    (existing.state === "running" || existing.state === "suspending");
  // Providers that choose their kind at provision time may differ from the stored kind.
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
  const legacyMemoryGb = existing.kind === provisionKind ? local?.legacyMemoryGb : null;
  const heldMemoryGb =
    reconnecting || existing.state === "booting"
      ? (previousLocalMemoryGb ?? legacyMemoryGb ?? null)
      : existing.state === "error" || existing.state === "suspending"
        ? previousLocalMemoryGb
        : null;
  const guestMemoryGb = (ref: ComputerRef) => {
    // A machine keeps the memory it was created with, even one that was stopped and started again.
    if (ref.memoryGb !== undefined) return Math.ceil(ref.memoryGb);
    return heldMemoryGb !== null &&
      !ref.fresh &&
      !ref.started &&
      ref.providerRef === existing.providerRef &&
      ref.kind === existing.kind
      ? heldMemoryGb
      : (local?.requestedMemoryGb ?? null);
  };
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
  let bootClaim = {
    id: computerId,
    state: "booting" as const,
    updatedAt: claimStamp,
    ...previousRef,
    maintenanceId: existing.maintenanceId ?? null,
  };
  const renewBootClaim = async () => {
    const updatedAt = new Date(Math.max(Date.now(), bootClaim.updatedAt.getTime() + 1));
    const renewed = await deps.prisma.computer.updateMany({
      where: bootClaim,
      data: { updatedAt },
    });
    if (!renewed.count || Date.now() - updatedAt.getTime() >= BOOT_CLAIM_STALE_MS / 2) return false;
    bootClaim = { ...bootClaim, updatedAt };
    return true;
  };
  // Image downloads and large restores can outlive the claim, so renew it while they run.
  const holdingBootClaim = async <T>(lost: AbortController, work: (signal: AbortSignal) => T) => {
    // Another start may have taken over while this one stalled; it must not touch that one's VM.
    if (
      Date.now() - bootClaim.updatedAt.getTime() > BOOT_CLAIM_STALE_MS / 2 &&
      !(await renewBootClaim())
    )
      throw busy("boot_claim_lost");
    const finished = new AbortController();
    const renewing = keepBootClaim(renewBootClaim, finished.signal, lost);
    try {
      return await work(anySignal([context.signal, lost.signal]));
    } finally {
      finished.abort();
      await renewing;
    }
  };
  const signalReservation = () =>
    claimLocalMemoryGb !== null
      ? deps.events?.publishSpaceChange?.(deploymentModelChangesScope, "computerUpdates")
      : undefined;
  if (blocked) {
    await signalReservation();
    throw blocked.error;
  }
  const resumeOnly = needsOriginalDisk(existing);
  // A start that died may have left an empty machine or an older disk under the stored reference.
  const mayBeReplacement =
    reclaimStamp !== null &&
    !resumeOnly &&
    !sandboxKindCapabilities(existing.kind).refNamesLatestDisk;
  let provisioned: ComputerRef | undefined;
  let lostBootClaim = false;
  let activationMayHaveCommitted = false;
  let recoverySpent = false;
  let incomplete = mayBeReplacement;
  let browserSetupPending = false;
  let oldGuestInactive = false;
  let checkingMemory = heldMemoryGb === null && !reconnecting && local !== undefined;
  let restoring = false;
  try {
    await signalReservation();
    // A stopped guest that starts again keeps its own size, which the provider reports below.
    const restartsGuest =
      checkingMemory &&
      existing.providerRef !== null &&
      existing.kind === provisionKind &&
      (await bestEffort(
        "check stopped computer",
        deps.sandbox.isStopped?.(toComputerRef(existing), context),
      )) === true;
    context.signal.throwIfAborted();
    if (checkingMemory && !restartsGuest) await local?.assertMemory();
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
    const updateClaim = async (data: { restorePending: true } | { localMemoryGb: number }) => {
      const claimed = { ...data, updatedAt: bootClaim.updatedAt };
      const claim = await deps.prisma.computer.updateMany({ where: bootClaim, data: claimed });
      if (claim.count !== 1) throw busy("boot_claim_lost");
    };
    const markIncomplete = async () => {
      incomplete = true;
      await updateClaim({ restorePending: true });
    };
    const reserveRestart = async (guestGb: number | undefined) => {
      if (!local) return;
      oldGuestInactive = true;
      const memoryGb = Math.ceil(guestGb ?? local.requestedMemoryGb);
      // One recorded as running was checked when it started.
      if (reconnecting && memoryGb <= (heldMemoryGb ?? 0)) return;
      checkingMemory = true;
      // Never lowered here: recovery may still replace the guest at the requested size.
      if (memoryGb > (claimLocalMemoryGb ?? 0)) await updateClaim({ localMemoryGb: memoryGb });
      await local.assertMemory(memoryGb);
      checkingMemory = false;
    };
    const provisionAt = (
      signal: AbortSignal,
      startSize: ComputerSize | undefined,
      useTrial = trial,
    ) =>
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
              ...(resumeOnly && { resumeOnly }),
              // A save from an older release has no time; the provider keeps its own state then.
              savedAt:
                existing.homeRevision === "empty"
                  ? undefined
                  : (existing.homeRevisionAt ?? undefined),
              ...(!resumeOnly &&
              !reconnecting &&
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
              ...((heldMemoryGb !== null || reconnecting || restartsGuest) && local
                ? {
                    beforeLocalVmCreate: async () => {
                      oldGuestInactive = true;
                      checkingMemory = true;
                      await local.assertMemory();
                      checkingMemory = false;
                    },
                  }
                : {}),
              ...(local && { beforeLocalVmRestart: reserveRestart }),
            },
            { ...context, signal },
          ),
      );
    const requestMachine = async (signal: AbortSignal) => {
      const start = performance.now();
      try {
        return await provisionAt(signal, size, trial);
      } catch (error) {
        // A provider that cannot move the computer to the plan's size starts it at the size it has.
        if (!(error instanceof SandboxSizeUnavailableError)) throw error;
        log.warn("computer.size_unavailable", { size, reason: error.reason });
        return await provisionAt(signal, undefined, false);
      } finally {
        timings.providerReadyMs += Math.round(performance.now() - start);
      }
    };
    const provision = async () => {
      const lost = new AbortController();
      const machine = await (local
        ? holdingBootClaim(lost, requestMachine)
        : requestMachine(context.signal)
      ).catch((error) => {
        if (!resumeOnly || !isSandboxGoneError(error)) throw error;
        // A local VM that no longer runs holds no memory.
        if (local) oldGuestInactive = true;
        throw new ComputerRecoveryRequiredError();
      });
      // Keep a returned machine for fenced rollback even if renewing its claim throws.
      provisioned = machine;
      if (machine.started && !machine.fresh) oldGuestInactive = false;
      // A slow provider may have returned the same guest a successor has already resumed.
      if (
        (lost.signal.aborted || isAbandonedLifecycleClaim(bootClaim.updatedAt)) &&
        !(await renewBootClaim())
      ) {
        lostBootClaim = true;
        throw busy("boot_claim_lost");
      }
      return machine;
    };
    // A new machine under the stored name, or one that may be, is incomplete until restored. Mark
    // it as soon as the provider returns it, so a start that fails or dies after that point leaves
    // the row marked; a failed start records the mark even if this write did not land.
    const markReplacement = async (next: ComputerRef) => {
      const same = next.kind === existing.kind && next.providerRef === existing.providerRef;
      if (resumeOnly) {
        if (!same || (next.fresh && !(await homeIsMounted(deps.home, deps.sandbox, next, context))))
          throw new ComputerRecoveryRequiredError();
        return;
      }
      if (mayBeReplacement || (same && next.fresh)) await markIncomplete();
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
      const restores = !resumeOnly && (incomplete || needsWorkspaceRestore(existing, current));
      if (restores) {
        await onProgress?.("restoring");
        const lost = new AbortController();
        const restoreStarted = performance.now();
        try {
          await holdingBootClaim(lost, (signal) => {
            restoring = true;
            return getLogger().withContext(
              { "computer.id": computerId, "run.id": context.runId },
              () =>
                restoreComputerWorkspace(deps.home, deps.sandbox, existing.homeKey, current, {
                  ...context,
                  signal,
                }),
            );
          });
          restoring = false;
        } finally {
          timings.restoreMs += Math.round(performance.now() - restoreStarted);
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
      if (holdsOnlyLocalCopy(existing, ref) || (!autoRecovery && reconnecting && !ref.fresh))
        throw error;
      if (!autoRecovery || recovery === "quarantine") {
        recoverySpent = true;
        throw error;
      }
      // A replacement local VM needs its memory reserved before the damaged machine is removed.
      if (local) await local.assertMemory();
      if (!(await claimAutoRecovery(deps.prisma, existing, bootClaim.updatedAt))) {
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
          oldGuestInactive = true;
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
          ...(replacement && existing.homeBackupPendingAt && { homeBackupPendingAt: null }),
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
        if (!replacement) await retainSaveLimitOnResume(tx, existing);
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
    const restoreFailed = restoring && !context.signal.aborted;
    const restoreExhausted = restoreFailed && !!existing.restoreRetryAt;
    const quarantine = restoreExhausted || (recoverySpent && isSandboxDamagedError(error));
    const keepLive = reconnecting && !browserSetupPending;
    // A first start has no previous guest to displace. Park its partial download
    // on disk for the next attempt, keeping the cleanup job until the reference is stored.
    const retainForRetry =
      browserSetupPending &&
      !existing.providerRef &&
      provisioned?.fresh === true &&
      !isSandboxDamagedError(error);
    const retained = holdsOnlyLocalCopy(existing, provisioned) ? provisioned : undefined;
    const rollback =
      cleanup || (retained && !retained.started)
        ? undefined
        : provisionRollback(provisioned, keepLive, quarantine);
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
          retained !== undefined,
        )
      : undefined;
    const survivingGuest =
      cleanup?.ref ?? (rollback ? (rollbackError ? rollback : undefined) : retained);
    // A replacement local VM has no deferred cleanup job. The row must own its reference.
    const stillReconnecting =
      keepLive && !oldGuestInactive && !cleanup && !(local && provisioned?.fresh);
    const { kept, releaseControl, data } = failedProvision(existing, {
      provisioned: cleanup?.ref ?? provisioned,
      reconnecting: stillReconnecting,
      pendingRevoke: Boolean(pendingRevoke),
      incomplete,
      damaged: quarantine,
      unsafeStop: isSandboxUnsafeStopError(error) || isSandboxUnsafeStopError(rollbackError),
      rollbackFailed: Boolean(survivingGuest),
      retainForRetry,
    });
    // A failed import gets one more start. Activation or explicit replacement clears the mark.
    const restoreRetryAt = restoreFailed && !restoreExhausted ? new Date() : undefined;
    // An unanswered lookup cannot release the old reservation. Confirmed removal can.
    const liveMemoryGb =
      rollback || provisioned?.memoryGb === undefined ? heldMemoryGb : guestMemoryGb(provisioned);
    const failedMemoryGb = survivingGuest
      ? guestMemoryGb(survivingGuest)
      : rollback || oldGuestInactive
        ? null
        : liveMemoryGb;
    const refusedStart = checkingMemory || (!provisioned && error instanceof ComputerBusyError);
    const rollbackData = {
      ...data,
      ...(refusedStart && (existing.state === "stopped" || existing.state === "suspended")
        ? { state: existing.state }
        : {}),
      // Rolling back a remote replacement leaves the original local VM running.
      ...memorySnapshot(data.state === "running" ? liveMemoryGb : failedMemoryGb),
      ...(restoreRetryAt ? { restoreRetryAt } : {}),
    };
    let recordedFailure: boolean;
    try {
      recordedFailure = await deps.prisma.$transaction(async (tx) => {
        const recorded = await tx.computer.updateMany({
          where: bootClaim,
          data: rollbackData,
        });
        if (!recorded.count) return false;
        // Stored, so its record goes too. One this write did not store keeps its record.
        if (kept) await deps.jobs.cancelIn(tx, machineCleanupJobKey(kept.kind, kept.providerRef));
        return true;
      });
    } catch (recordError) {
      throw new AggregateError(
        [error, ...(rollbackError ? [rollbackError] : []), recordError],
        "Computer provisioning failed and its failure could not be recorded",
      );
    }
    await signalReservation();
    if (recordedFailure && releaseControl)
      await bestEffort(
        "teaching recording of a damaged computer",
        endTeachingWithLease(deps, existing.spaceId, existing.controlLeaseId),
      );
    if (recordedFailure && restoreExhausted) {
      if (rollbackError)
        log.warn("computer.rollback_failed", { provider: provisioned?.kind, error: rollbackError });
      throw new ComputerRecoveryRequiredError();
    }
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
