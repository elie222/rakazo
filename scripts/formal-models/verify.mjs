#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "tla-ts";

const dir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Verifies every formal model in scripts/formal-models/:
 * 1. The baseline spec passes all invariants and liveness properties with at least
 *    `minDistinctStates` reachable states (guarding against vacuous specs).
 * 2. Each deliberate regression mutation fails with the expected violation name
 *    (proving the invariants and temporal properties are sensitive to real bugs).
 */
const MODELS = [
  {
    name: "ai-consent",
    tla: "ai-consent.tla",
    cfg: "ai-consent.cfg",
    minDistinctStates: 3000,
    mutations: [
      {
        name: "grant-wins",
        replace: ["GrantWins = FALSE", "GrantWins = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoInventedPermission",
      },
      {
        name: "reset-on-revoke",
        replace: ["ResetOnRevoke = FALSE", "ResetOnRevoke = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleApproval",
      },
      {
        name: "ignore-disclosure",
        replace: ["IgnoreDisclosure = FALSE", "IgnoreDisclosure = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleApproval",
      },
      {
        name: "publish-stale-copy",
        replace: ["PublishStaleCopy = FALSE", "PublishStaleCopy = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "PreserveDecision",
      },
      {
        name: "legacy-revoke-after-switch",
        replace: ["LegacyRevokeAfterSwitch = FALSE", "LegacyRevokeAfterSwitch = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "PreserveDecision",
      },
      {
        name: "skip-revision",
        replace: ["SkipRevision = FALSE", "SkipRevision = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleApproval",
      },
      {
        name: "read-old-grant",
        replace: ["ReadOldGrant = FALSE", "ReadOldGrant = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoInventedPermission",
      },
    ],
  },
  {
    name: "hosted-credits",
    tla: "hosted-credits.tla",
    cfg: "hosted-credits.cfg",
    minDistinctStates: 60,
    mutations: [
      {
        name: "ignore-available-balance",
        replace: ["SkipFunds = FALSE", "SkipFunds = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "AffordableReservation",
      },
      {
        name: "debit-replayed-reservation",
        replace: ["DebitReplay = FALSE", "DebitReplay = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "Conservation",
      },
      {
        name: "correct-from-pre-lock-amount",
        replace: ["UseStaleAmount = FALSE", "UseStaleAmount = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "Conservation",
      },
      {
        name: "settle-over-correction",
        replace: ["OverwriteCorrection = FALSE", "OverwriteCorrection = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "CorrectionStands",
      },
    ],
  },
  {
    name: "routine-tick",
    tla: "routine-tick.tla",
    cfg: "routine-tick.cfg",
    minDistinctStates: 56,
    mutations: [
      {
        name: "skip-watch-comparison",
        replace: ["SkipWatch = FALSE", "SkipWatch = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleCommit",
      },
      {
        name: "skip-occurrence-comparison",
        replace: ["SkipDue = FALSE", "SkipDue = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "SingleClaim",
      },
      {
        name: "ignore-concurrent-edit",
        replace: ["SkipVersion = FALSE", "SkipVersion = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleEdit",
      },
    ],
  },
  {
    name: "routine-lifecycle",
    tla: "routine-lifecycle.tla",
    cfg: "routine-lifecycle.cfg",
    minDistinctStates: 25,
    mutations: [
      {
        name: "exclude-only-space-events",
        replace: ["EventOnlyGuard = FALSE", "EventOnlyGuard = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoDeletionWithSubscriptions",
      },
      {
        name: "skip-active-run-guard",
        replace: ["SkipRunGuard = FALSE", "SkipRunGuard = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoDeletionWithActiveRuns",
      },
      {
        name: "skip-cron-guard",
        replace: ["SkipCronGuard = FALSE", "SkipCronGuard = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "PreserveRescheduledRoutine",
      },
    ],
  },
  {
    name: "outbox",
    tla: "outbox.tla",
    cfg: "outbox.cfg",
    minDistinctStates: 6000,
    mutations: [
      {
        name: "mutate-nonce-on-retry",
        replace: ["MutateNonceOnRetry = FALSE", "MutateNonceOnRetry = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "OneDurableMessagePerNonce",
      },
      {
        name: "remove-receipt-scope-guard",
        replace: ["SkipReceiptScopeGuard = FALSE", "SkipReceiptScopeGuard = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleReceiptSettlesNewSession",
      },
      {
        name: "drop-after-seq-floor",
        replace: ["DropAfterSeqFloor = FALSE", "DropAfterSeqFloor = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoEchoHidesBoth",
      },
      {
        name: "drop-disk-persist-on-enqueue",
        replace: ["SkipDiskPersistOnEnqueue = FALSE", "SkipDiskPersistOnEnqueue = TRUE"],
        expectedStatus: "liveness-violation",
        expectedViolation: "EventualDelivery",
      },
    ],
  },
  {
    name: "screen-lease",
    tla: "screen-lease.tla",
    cfg: "screen-lease.cfg",
    minDistinctStates: 600,
    mutations: [
      {
        name: "skip-take-fence-guard",
        replace: ["SkipTakeFenceGuard = FALSE", "SkipTakeFenceGuard = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleControl",
      },
      {
        name: "skip-release-fence-guard",
        replace: ["SkipReleaseFenceGuard = FALSE", "SkipReleaseFenceGuard = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleRelease",
      },
      {
        name: "kill-on-rejected-release",
        replace: ["KillOnRejectedRelease = FALSE", "KillOnRejectedRelease = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleBrowserKill",
      },
      {
        name: "drop-fence-on-warm-release",
        replace: ["DropFenceOnWarmRelease = FALSE", "DropFenceOnWarmRelease = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "MonotonicSlotFence",
      },
      {
        name: "skip-failed-teardown-retry",
        replace: ["SkipFailedTeardownRetry = FALSE", "SkipFailedTeardownRetry = TRUE"],
        expectedStatus: "liveness-violation",
        expectedViolation: "NoWedgedRelease",
      },
    ],
  },
  {
    name: "run-lease",
    tla: "run-lease.tla",
    cfg: "run-lease.cfg",
    minDistinctStates: 250,
    mutations: [
      {
        name: "skip-claim-fence-cas",
        replace: ["SkipClaimFenceCAS = FALSE", "SkipClaimFenceCAS = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "UniqueActiveLease",
      },
      {
        name: "skip-finalize-fence-guard",
        replace: ["SkipFinalizeFenceGuard = FALSE", "SkipFinalizeFenceGuard = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleFinalize",
      },
      {
        name: "skip-requeue-fence-guard",
        replace: ["SkipRequeueFenceGuard = FALSE", "SkipRequeueFenceGuard = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleRequeue",
      },
      {
        name: "skip-expired-takeover",
        replace: ["SkipExpiredTakeover = FALSE", "SkipExpiredTakeover = TRUE"],
        expectedStatus: "liveness-violation",
        expectedViolation: "EventualCompletion",
      },
    ],
  },
  {
    name: "run-lifecycle",
    tla: "run-lifecycle.tla",
    cfg: "run-lifecycle.cfg",
    minDistinctStates: 1500,
    mutations: [
      {
        name: "count-claims-as-attempts",
        replace: ["CountClaims = FALSE", "CountClaims = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "AttemptClosed",
      },
      {
        name: "count-neutral-waits",
        replace: ["CountWaits = FALSE", "CountWaits = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "SetupBudget",
      },
      {
        name: "keep-streak-across-interruption",
        replace: ["KeepStreak = FALSE", "KeepStreak = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "SetupBudget",
      },
      {
        name: "release-before-recording-failure",
        replace: ["SplitFailureWrite = FALSE", "SplitFailureWrite = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "AttemptClosed",
      },
      {
        name: "answer-after-cancel",
        replace: ["SkipResumeGuard = FALSE", "SkipResumeGuard = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "CancellationFinal",
      },
      {
        name: "duplicate-retry",
        replace: ["SkipRetryUniqueness = FALSE", "SkipRetryUniqueness = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "OneSuccessor",
      },
    ],
  },
  {
    name: "inbox-cache",
    tla: "inbox-cache.tla",
    cfg: "inbox-cache.cfg",
    minDistinctStates: 1000,
    mutations: [
      {
        name: "skip-sign-out-epoch-bump",
        replace: ["SkipSignOutEpochBump = FALSE", "SkipSignOutEpochBump = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoSignedOutDataInMemory",
      },
      {
        name: "skip-disk-write-epoch-guard",
        replace: ["SkipDiskWriteEpochGuard = FALSE", "SkipDiskWriteEpochGuard = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoSignedOutDataOnDisk",
      },
      {
        name: "allow-disk-overwrite-live",
        replace: ["AllowDiskOverwriteLive = FALSE", "AllowDiskOverwriteLive = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleOverwrite",
      },
      {
        name: "clear-cache-on-account-switch",
        replace: ["ClearCacheOnAccountSwitch = FALSE", "ClearCacheOnAccountSwitch = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoRegressionToLoading",
      },
      {
        name: "skip-background-revalidate",
        replace: ["SkipBackgroundRevalidate = FALSE", "SkipBackgroundRevalidate = TRUE"],
        expectedStatus: "liveness-violation",
        expectedViolation: "EventuallyLive",
      },
    ],
  },
  {
    name: "web-thread-cache",
    tla: "web-thread-cache.tla",
    cfg: "web-thread-cache.cfg",
    minDistinctStates: 500,
    mutations: [
      {
        name: "skip-sign-out-epoch-bump",
        replace: ["SkipSignOutEpochBump = FALSE", "SkipSignOutEpochBump = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoSignedOutData",
      },
      {
        name: "allow-disk-overwrite-live",
        replace: ["AllowDiskOverwriteLive = FALSE", "AllowDiskOverwriteLive = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoStaleDiskOverwrite",
      },
      {
        name: "drop-cache-on-status-change",
        replace: ["DropCacheOnStatusChange = FALSE", "DropCacheOnStatusChange = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoRegressionToBlank",
      },
      {
        name: "allow-roster-flicker",
        replace: ["AllowRosterFlicker = FALSE", "AllowRosterFlicker = TRUE"],
        expectedStatus: "invariant-violation",
        expectedViolation: "NoUnreadFlicker",
      },
      {
        name: "allow-mark-read-override-manual-unread",
        replace: [
          "AllowMarkReadOverrideManualUnread = FALSE",
          "AllowMarkReadOverrideManualUnread = TRUE",
        ],
        expectedStatus: "invariant-violation",
        expectedViolation: "ManualUnreadWins",
      },
    ],
  },
];

function applyMutation(configText, [from, to], mutationName) {
  assert(
    configText.includes(from),
    `Mutation "${mutationName}" could not find "${from}" in config`,
  );
  return configText.replace(from, to);
}

export async function verifyModels({ quiet = false } = {}) {
  const summaries = [];

  for (const model of MODELS) {
    const source = readFileSync(path.join(dir, model.tla), "utf8");
    const baseConfig = readFileSync(path.join(dir, model.cfg), "utf8");

    const started = Date.now();
    const baseline = await check({
      source,
      config: baseConfig,
      livenessCheck: "final",
    });

    assert.equal(
      baseline.status,
      "success",
      `Baseline model "${model.name}" failed with status=${baseline.status}, violation=${baseline.violation?.name ?? "none"}, failure=${baseline.failure?.message ?? "none"}`,
    );
    assert(
      baseline.distinctStates >= model.minDistinctStates,
      `Baseline model "${model.name}" explored only ${baseline.distinctStates} distinct states (expected >= ${model.minDistinctStates})`,
    );

    if (!quiet) {
      console.log(
        `[ok] ${model.name}: ${baseline.distinctStates} distinct states (${baseline.generatedStates} generated, depth ${baseline.depth}, ${Date.now() - started}ms)`,
      );
    }

    const mutationResults = [];
    for (const mutation of model.mutations) {
      const mutatedConfig = applyMutation(baseConfig, mutation.replace, mutation.name);
      const mutStarted = Date.now();
      const result = await check({
        source,
        config: mutatedConfig,
        livenessCheck: "final",
      });

      assert.equal(
        result.status,
        mutation.expectedStatus,
        `Mutation "${model.name}/${mutation.name}" expected status "${mutation.expectedStatus}" but got "${result.status}" (violation=${result.violation?.name ?? "none"}, failure=${result.failure?.message ?? "none"})`,
      );

      const violationName =
        result.violation?.name ?? result.violation?.properties?.[0] ?? "unknown";
      assert.equal(
        violationName,
        mutation.expectedViolation,
        `Mutation "${model.name}/${mutation.name}" expected violation "${mutation.expectedViolation}" but got "${violationName}"`,
      );

      mutationResults.push({
        name: mutation.name,
        status: result.status,
        violation: violationName,
        traceLength: result.violation?.trace?.length ?? 0,
      });

      if (!quiet) {
        console.log(
          `[caught] ${model.name}/${mutation.name}: ${result.status} (${violationName}, trace=${result.violation?.trace?.length ?? 0} steps, ${Date.now() - mutStarted}ms)`,
        );
      }
    }

    summaries.push({
      name: model.name,
      distinctStates: baseline.distinctStates,
      generatedStates: baseline.generatedStates,
      depth: baseline.depth,
      mutations: mutationResults,
    });
  }

  return summaries;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await verifyModels();
}
