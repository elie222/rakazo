import { randomUUID } from "node:crypto";
import type { AgentRunRequest, AgentRuntime, JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import { MEMORY_ARCHIVE_PATH, MEMORY_INDEX_PATH, MEMORY_LOG_PATH } from "@rakazo/contracts";
import { byteLength, deadlineSignal } from "@rakazo/core";
import type { HeldLease, PrismaClient, ThreadEvents } from "@rakazo/db";
import { assertLeaseHeld, LeaseHeldError, recordUsage, withLease } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type {
  DreamGateDecision,
  DreamPlan,
  DreamPromptPair,
  DreamRevisions,
  DreamRunStats,
  DreamScope,
  DreamSnapshot,
  DreamTriggerReason,
  MemoryEntryKind,
  MemoryEntryRecord,
  MemoryEntryScope,
  MemoryEntryTier,
} from "@rakazo/memory";
import {
  commitMemoryDreamRun,
  comparePromptOrder,
  DREAM_PROMPT_VERSION,
  dreamRevisionKey,
  extractLeadingHeading,
  parseDreamModelOutput,
  recordFailedOrRejectedDreamRun,
  renderMemoryDocument,
  runExpiryOnlyMaintenance,
  validateDreamPlan,
} from "@rakazo/memory";
import type { CodexLiveCatalog } from "../../runtime/pi/models/pi-codex-catalog.js";
import { resolveDreamModel } from "./memory-dream-model.js";

const DREAM_LEASE_TTL_MS = 5 * 60_000;
const DREAM_RUNTIME_TIMEOUT_MS = 4 * 60_000;
const DREAM_MAX_COLD_ENTRIES_IN_PROMPT = 100;
const EFFECTIVE_RUN_STATUSES = new Set(["applied", "noop", "reverted"]);
const RUNTIME_FAILURE_TEXT_RE = /^(?:I hit a problem:|Unknown model )/i;

export interface MemoryDreamServiceDeps {
  prisma: PrismaClient;
  runtime: AgentRuntime;
  jobs?: JobPublisher;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  secretStore?: SecretStore;
  billingEnabled?: boolean;
  deploymentModelKey?: string;
  deploymentModelConfigured?: boolean;
  codexCatalog?: CodexLiveCatalog;
  mcpAllowPrivateEndpoint?: boolean;
  env?: NodeJS.ProcessEnv;
  resolveModel?: (scope: {
    userId: string;
    spaceId: string;
    botId?: string;
  }) => Promise<AgentRunRequest["model"]>;
  now?: () => Date;
}

export interface DreamTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface RunBotMemoryDreamInput {
  spaceId: string;
  botId: string;
  triggerReason: DreamTriggerReason;
  force?: boolean;
  dryRun?: boolean;
  skipBilling?: boolean;
  skipChainShared?: boolean;
  deferFailureRecord?: boolean;
  now?: Date;
  model?: AgentRunRequest["model"];
}

export interface RunSharedMemoryDreamInput {
  spaceId: string;
  triggerReason: DreamTriggerReason;
  force?: boolean;
  dryRun?: boolean;
  skipBilling?: boolean;
  deferFailureRecord?: boolean;
  now?: Date;
  model?: AgentRunRequest["model"];
}

export interface RunMemoryDreamingInput {
  spaceId: string;
  scope: DreamScope;
  botId?: string;
  triggerReason: DreamTriggerReason;
  force?: boolean;
  dryRun?: boolean;
  skipBilling?: boolean;
  skipChainShared?: boolean;
  deferFailureRecord?: boolean;
  now?: Date;
  model?: AgentRunRequest["model"];
}

export type MemoryDreamRunResult =
  | { outcome: "locked" }
  | { outcome: "skipped"; reason: string }
  | { outcome: "expiry_only"; archivedCount: number }
  | { outcome: "conflict" }
  | { outcome: "failed"; runId: string | null; error: string; usage: DreamTokenUsage }
  | { outcome: "rejected"; runId: string; rejectReason: string; usage: DreamTokenUsage }
  | {
      outcome: "applied" | "noop";
      runId: string;
      stats: DreamRunStats;
      beforeRevisions: DreamRevisions;
      afterRevisions: DreamRevisions;
      snapshot: DreamSnapshot | null;
      usage: DreamTokenUsage;
      cursorFromSeq: number | null;
      cursorToSeq: number | null;
    }
  | {
      outcome: "dry_run";
      valid: boolean;
      rejectReason?: string;
      plan: DreamPlan | null;
      usage: DreamTokenUsage;
      cursorFromSeq: number | null;
      cursorToSeq: number | null;
      rawText: string;
    };

export type LoadedDocRow = {
  path: string;
  content: string;
  revision: number;
  entriesSyncedAt: Date | null;
};

export type DreamThreadMessageRow = {
  id: string;
  seq: number;
  role: string;
  blocks: unknown;
  createdAt: Date;
  steeringMessages?: Array<{ id: string }>;
  sourceRuns?: Array<{ id: string }>;
};

export function toMemoryEntryRecord(row: {
  id: string;
  spaceId: string;
  userId: string;
  botId: string | null;
  scope: string;
  documentPath: string;
  authorBotId: string | null;
  kind: string;
  tier: string;
  shortId: string;
  topic: string;
  content: string;
  savedDate: string | null;
  expiresAt: string | null;
  endsWhen: string | null;
  importance: number;
  hitCount: number;
  lastUsedAt: Date | null;
  supersededById: string | null;
  sourceRunId: string | null;
  sourceThreadId: string | null;
  createdAt: Date;
  updatedAt: Date;
}): MemoryEntryRecord {
  const scope: MemoryEntryScope = row.scope === "bot" ? "bot" : "user";
  const kind: MemoryEntryKind = row.kind === "log" ? "log" : "profile";
  const tier: MemoryEntryTier =
    row.tier === "cold" ? "cold" : row.tier === "archived" ? "archived" : "hot";
  return {
    id: row.id,
    spaceId: row.spaceId,
    userId: row.userId,
    botId: row.botId,
    scope,
    documentPath: row.documentPath,
    authorBotId: row.authorBotId,
    kind,
    tier,
    shortId: row.shortId,
    topic: row.topic,
    content: row.content,
    savedDate: row.savedDate,
    expiresAt: row.expiresAt,
    endsWhen: row.endsWhen,
    importance: row.importance,
    hitCount: row.hitCount,
    lastUsedAt: row.lastUsedAt,
    supersededById: row.supersededById,
    sourceRunId: row.sourceRunId,
    sourceThreadId: row.sourceThreadId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function isWaitingMessage(
  msg: Pick<DreamThreadMessageRow, "steeringMessages" | "sourceRuns">,
): boolean {
  return (msg.steeringMessages?.length ?? 0) > 0 || (msg.sourceRuns?.length ?? 0) > 0;
}

export function buildExpectedLocks(
  scope: DreamScope,
  docs: readonly LoadedDocRow[],
): { expectedRevisions: DreamRevisions; expectedSyncedAt: Record<string, Date | null> } {
  const expectedRevisions: DreamRevisions = {};
  const expectedSyncedAt: Record<string, Date | null> = {};
  const defaultPaths =
    scope === "bot"
      ? [MEMORY_INDEX_PATH, MEMORY_LOG_PATH, MEMORY_ARCHIVE_PATH]
      : [MEMORY_INDEX_PATH, MEMORY_ARCHIVE_PATH];
  for (const path of defaultPaths) {
    const key = dreamRevisionKey(scope, path);
    expectedRevisions[key] = 0;
    expectedSyncedAt[key] = null;
  }
  for (const doc of docs) {
    const key = dreamRevisionKey(scope, doc.path);
    expectedRevisions[key] = doc.revision;
    expectedSyncedAt[key] = doc.entriesSyncedAt;
  }
  return { expectedRevisions, expectedSyncedAt };
}

export function selectPromptEntries(
  entries: readonly MemoryEntryRecord[],
  promoteToHot: readonly MemoryEntryRecord[],
  priorityShortIds?: ReadonlySet<string>,
): { hotEntries: MemoryEntryRecord[]; coldEntries: MemoryEntryRecord[] } {
  const hotEntries = entries
    .filter((entry) => entry.supersededById === null && entry.tier === "hot")
    .sort(comparePromptOrder);
  const allCold = entries
    .filter((entry) => entry.supersededById === null && entry.tier === "cold")
    .sort(comparePromptOrder);
  if (allCold.length <= DREAM_MAX_COLD_ENTRIES_IN_PROMPT) {
    return { hotEntries, coldEntries: allCold };
  }
  const signalTargets = priorityShortIds
    ? allCold.filter((entry) => priorityShortIds.has(entry.shortId))
    : [];
  const signalTargetIds = new Set(signalTargets.map((entry) => entry.id));
  const promoteIds = new Set(promoteToHot.map((entry) => entry.id));
  const nonSignalCold = allCold.filter((entry) => !signalTargetIds.has(entry.id));
  const remainingSlots = Math.max(0, DREAM_MAX_COLD_ENTRIES_IN_PROMPT - signalTargets.length);
  const prioritizedRest = [
    ...nonSignalCold.filter((entry) => promoteIds.has(entry.id)),
    ...nonSignalCold.filter((entry) => !promoteIds.has(entry.id)),
  ].slice(0, remainingSlots);
  return {
    hotEntries,
    coldEntries: [...signalTargets, ...prioritizedRest],
  };
}

export function selectReadOnlySharedEntries(
  entries: readonly MemoryEntryRecord[],
): MemoryEntryRecord[] {
  const active = entries.filter(
    (entry) => entry.supersededById === null && entry.tier !== "archived",
  );
  const hot = active.filter((entry) => entry.tier === "hot").sort(comparePromptOrder);
  const cold = active.filter((entry) => entry.tier === "cold");
  if (cold.length <= DREAM_MAX_COLD_ENTRIES_IN_PROMPT) {
    return [...hot, ...cold.sort(comparePromptOrder)];
  }
  const prioritizedCold = [...cold]
    .sort((left, right) => {
      const leftEnds = left.endsWhen !== null ? 1 : 0;
      const rightEnds = right.endsWhen !== null ? 1 : 0;
      if (rightEnds !== leftEnds) return rightEnds - leftEnds;
      if (right.importance !== left.importance) return right.importance - left.importance;
      const updatedDiff = right.updatedAt.getTime() - left.updatedAt.getTime();
      if (updatedDiff !== 0) return updatedDiff;
      return comparePromptOrder(left, right);
    })
    .slice(0, DREAM_MAX_COLD_ENTRIES_IN_PROMPT)
    .sort(comparePromptOrder);
  return [...hot, ...prioritizedCold];
}

export function measureL1Bytes(
  entries: readonly MemoryEntryRecord[],
  docs: readonly LoadedDocRow[],
): { l1UsedBytes: number; l1Heading: string | null } {
  const l1Doc = docs.find((doc) => doc.path === MEMORY_INDEX_PATH);
  const l1Heading = l1Doc ? extractLeadingHeading(l1Doc.content) : null;
  const hotProfile = entries
    .filter(
      (entry) =>
        entry.supersededById === null &&
        entry.tier === "hot" &&
        entry.kind === "profile" &&
        entry.documentPath === MEMORY_INDEX_PATH,
    )
    .sort(comparePromptOrder);
  const l1UsedBytes = byteLength(
    renderMemoryDocument(hotProfile, { path: MEMORY_INDEX_PATH, heading: l1Heading }),
  );
  return { l1UsedBytes, l1Heading };
}

export async function runWithLeaseLock<T>(
  prisma: PrismaClient,
  key: string,
  work: (lease: HeldLease) => Promise<T>,
): Promise<T | { outcome: "locked" }> {
  try {
    return await withLease(prisma, key, { ttlMs: DREAM_LEASE_TTL_MS }, (lease) => work(lease));
  } catch (error) {
    if (error instanceof LeaseHeldError) {
      return { outcome: "locked" };
    }
    throw error;
  }
}

export async function loadLastEffectiveRun(
  prisma: PrismaClient,
  recentRuns: ReadonlyArray<{
    id: string;
    status: string;
    createdAt: Date;
    cursorToSeq: number | null;
  }>,
  where: { spaceId: string; scope: DreamScope; botId: string | null },
) {
  return (
    recentRuns.find((run) => EFFECTIVE_RUN_STATUSES.has(run.status)) ??
    (await prisma.memoryDreamRun.findFirst({
      where: {
        spaceId: where.spaceId,
        scope: where.scope,
        botId: where.botId,
        status: { in: ["applied", "noop", "reverted"] },
      },
      select: { id: true, status: true, createdAt: true, cursorToSeq: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }))
  );
}

export function effectiveTriggerReason(
  requested: DreamTriggerReason,
  gateDecision: DreamGateDecision | undefined,
): DreamTriggerReason {
  if (gateDecision?.action !== "run") return requested;
  if (requested === "manual" || requested === "eval") return requested;
  return gateDecision.triggerReason;
}

export async function handleExpiryOnly(
  deps: MemoryDreamServiceDeps,
  params: {
    spaceId: string;
    userId: string;
    scope: DreamScope;
    botId: string | null;
    endedBefore: string;
    now: Date;
    dryRun?: boolean;
  },
): Promise<MemoryDreamRunResult> {
  if (params.dryRun) {
    return { outcome: "skipped", reason: "expiry_only_dry_run" };
  }
  const { archivedCount } = await runExpiryOnlyMaintenance(deps.prisma, {
    spaceId: params.spaceId,
    userId: params.userId,
    scope: params.scope,
    botId: params.botId,
    endedBefore: params.endedBefore,
    now: params.now,
  });
  if (archivedCount > 0) {
    await bestEffort(
      "publish memory expiry change",
      Promise.resolve(deps.events?.publishSpaceChange?.(params.spaceId, "memory")),
    );
  }
  return { outcome: "expiry_only", archivedCount };
}

export async function executeDreamModelAndCommit(
  deps: MemoryDreamServiceDeps,
  params: {
    spaceId: string;
    userId: string;
    scope: DreamScope;
    botId: string | null;
    threadId?: string | null;
    triggerReason: DreamTriggerReason;
    today: string;
    endedBefore: string;
    now: Date;
    dryRun: boolean;
    skipBilling: boolean;
    deferFailureRecord?: boolean;
    lease: HeldLease;
    modelOverride?: AgentRunRequest["model"];
    prompt: DreamPromptPair;
    activeEntries: readonly MemoryEntryRecord[];
    allowedEntryShortIds: ReadonlySet<string>;
    allowedScratchpadIds: ReadonlySet<string>;
    allowedReadOnlySharedShortIds: ReadonlySet<string>;
    expectedRevisions: DreamRevisions;
    expectedSyncedAt: Readonly<Record<string, Date | null>>;
    expectedScratchpadUpdatedAt?: Readonly<Record<string, Date>>;
    cursorFromSeq: number | null;
    cursorToSeq: number | null;
    consumedSignalRunIds?: readonly string[];
    consumedSignalCountsByRunId?: Readonly<Record<string, number>>;
  },
): Promise<MemoryDreamRunResult> {
  let model: AgentRunRequest["model"] | null = null;
  try {
    model =
      params.modelOverride ??
      (await resolveDreamModel(
        {
          prisma: deps.prisma,
          runtime: deps.runtime,
          secretStore: deps.secretStore,
          billingEnabled: deps.billingEnabled,
          deploymentModelKey: deps.deploymentModelKey,
          deploymentModelConfigured: deps.deploymentModelConfigured,
          codexCatalog: deps.codexCatalog,
          mcpAllowPrivateEndpoint: deps.mcpAllowPrivateEndpoint,
          env: deps.env,
          resolveModel: deps.resolveModel,
        },
        {
          userId: params.userId,
          spaceId: params.spaceId,
          ...(params.scope === "bot" && params.botId ? { botId: params.botId } : {}),
        },
      ));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const emptyUsage: DreamTokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
    if (params.dryRun) {
      return {
        outcome: "dry_run",
        valid: false,
        rejectReason: message,
        plan: null,
        usage: emptyUsage,
        cursorFromSeq: params.cursorFromSeq,
        cursorToSeq: params.cursorToSeq,
        rawText: "",
      };
    }
    if (params.deferFailureRecord) {
      return { outcome: "failed", runId: null, error: message, usage: emptyUsage };
    }
    const { runId } = await recordFailedOrRejectedDreamRun(deps.prisma, {
      spaceId: params.spaceId,
      userId: params.userId,
      scope: params.scope,
      botId: params.botId,
      threadId: params.threadId ?? null,
      status: "failed",
      triggerReason: params.triggerReason,
      rejectReason: message.slice(0, 500),
      promptVersion: DREAM_PROMPT_VERSION,
      now: params.now,
    });
    return { outcome: "failed", runId, error: message, usage: emptyUsage };
  }

  if (!model) {
    return { outcome: "skipped", reason: "no_usable_model" };
  }

  const operationId = `dream:${params.scope}:${params.botId ?? params.spaceId}:${params.now.getTime()}:${randomUUID().slice(0, 8)}`;
  const usage: DreamTokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  const canRecordUsage =
    !params.skipBilling &&
    !params.dryRun &&
    typeof (deps.prisma as { $transaction?: unknown }).$transaction === "function";

  const recordUsageEvent = async (
    event: Extract<Parameters<NonNullable<AgentRunRequest["onUsage"]>>[0], { type: "usage" }>,
  ) => {
    usage.inputTokens += event.inputTokens ?? 0;
    usage.outputTokens += event.outputTokens ?? 0;
    usage.cacheReadTokens += event.cacheReadTokens ?? 0;
    if (!canRecordUsage) return;
    await bestEffort(
      "record memory dream usage",
      recordUsage(deps.prisma, event, {
        spaceId: params.spaceId,
        userId: params.userId,
        ...(params.scope === "bot" && params.botId ? { botId: params.botId } : {}),
        operationId,
        operationKind: "compaction",
      }),
    );
  };

  let doneText = "";
  let streamedText = "";
  let runtimeError: string | null = null;
  const runSignal = deadlineSignal(DREAM_RUNTIME_TIMEOUT_MS, params.lease.signal);

  try {
    for await (const event of deps.runtime.run(
      {
        botId: params.scope === "bot" && params.botId ? params.botId : `shared:${params.spaceId}`,
        threadId: operationId,
        runId: operationId,
        usageOperationKind: "compaction",
        onUsage: recordUsageEvent,
        prompt: params.prompt.user,
        instructions: params.prompt.system,
        history: [],
        tools: [],
        model,
        allowSilentEmpty: true,
      },
      {
        operationId,
        traceId: operationId,
        spaceId: params.spaceId,
        userId: params.userId,
        ...(params.scope === "bot" && params.botId ? { botId: params.botId } : {}),
        signal: runSignal,
      },
    )) {
      if (event.type === "usage" && !event.accounted) {
        await recordUsageEvent(event);
      }
      if (event.type === "text") {
        streamedText += event.text;
      }
      if (event.type === "done" && event.text) {
        doneText = event.text.trim();
      }
    }
    runSignal.throwIfAborted();
  } catch (error) {
    runtimeError = error instanceof Error ? error.message : String(error);
  }

  const rawText = doneText || streamedText.trim();
  const runtimeReportedFailure = rawText.length > 0 && RUNTIME_FAILURE_TEXT_RE.test(rawText);
  if (runtimeReportedFailure || runtimeError !== null) {
    const errorMessage =
      runtimeError ?? (runtimeReportedFailure ? rawText : "memory.dream runtime reported failure");
    if (params.dryRun) {
      return {
        outcome: "dry_run",
        valid: false,
        rejectReason: errorMessage,
        plan: null,
        usage,
        cursorFromSeq: params.cursorFromSeq,
        cursorToSeq: params.cursorToSeq,
        rawText,
      };
    }
    if (params.deferFailureRecord) {
      return { outcome: "failed", runId: null, error: errorMessage, usage };
    }
    const { runId } = await recordFailedOrRejectedDreamRun(deps.prisma, {
      spaceId: params.spaceId,
      userId: params.userId,
      scope: params.scope,
      botId: params.botId,
      threadId: params.threadId ?? null,
      status: "failed",
      triggerReason: params.triggerReason,
      rejectReason: errorMessage.slice(0, 500),
      promptVersion: DREAM_PROMPT_VERSION,
      modelProvider: model.provider,
      modelId: model.id,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      now: params.now,
    });
    return { outcome: "failed", runId, error: errorMessage, usage };
  }

  const parsed = parseDreamModelOutput(rawText);
  if (!parsed.ok) {
    if (params.dryRun) {
      return {
        outcome: "dry_run",
        valid: false,
        rejectReason: parsed.reason,
        plan: null,
        usage,
        cursorFromSeq: params.cursorFromSeq,
        cursorToSeq: params.cursorToSeq,
        rawText,
      };
    }
    const { runId } = await recordFailedOrRejectedDreamRun(deps.prisma, {
      spaceId: params.spaceId,
      userId: params.userId,
      scope: params.scope,
      botId: params.botId,
      threadId: params.threadId ?? null,
      status: "rejected",
      triggerReason: params.triggerReason,
      rejectReason: parsed.reason,
      promptVersion: DREAM_PROMPT_VERSION,
      modelProvider: model.provider,
      modelId: model.id,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      now: params.now,
    });
    return { outcome: "rejected", runId, rejectReason: parsed.reason, usage };
  }

  const validated = validateDreamPlan({
    scope: params.scope,
    plan: parsed.data,
    activeEntries: params.activeEntries,
    allowedEntryShortIds: params.allowedEntryShortIds,
    allowedScratchpadIds: params.allowedScratchpadIds,
    allowedReadOnlySharedShortIds: params.allowedReadOnlySharedShortIds,
    endedBefore: params.endedBefore,
  });

  if (!validated.ok) {
    if (params.dryRun) {
      return {
        outcome: "dry_run",
        valid: false,
        rejectReason: validated.rejectReason,
        plan: parsed.data,
        usage,
        cursorFromSeq: params.cursorFromSeq,
        cursorToSeq: params.cursorToSeq,
        rawText,
      };
    }
    const { runId } = await recordFailedOrRejectedDreamRun(deps.prisma, {
      spaceId: params.spaceId,
      userId: params.userId,
      scope: params.scope,
      botId: params.botId,
      threadId: params.threadId ?? null,
      status: "rejected",
      triggerReason: params.triggerReason,
      rejectReason: validated.rejectReason,
      promptVersion: DREAM_PROMPT_VERSION,
      modelProvider: model.provider,
      modelId: model.id,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      now: params.now,
    });
    return { outcome: "rejected", runId, rejectReason: validated.rejectReason, usage };
  }

  if (params.dryRun) {
    return {
      outcome: "dry_run",
      valid: true,
      plan: validated.plan,
      usage,
      cursorFromSeq: params.cursorFromSeq,
      cursorToSeq: params.cursorToSeq,
      rawText,
    };
  }

  const committed = await commitMemoryDreamRun(deps.prisma, {
    spaceId: params.spaceId,
    userId: params.userId,
    scope: params.scope,
    botId: params.botId,
    threadId: params.threadId ?? null,
    triggerReason: params.triggerReason,
    promptVersion: DREAM_PROMPT_VERSION,
    modelProvider: model.provider,
    modelId: model.id,
    cursorFromSeq: params.cursorFromSeq,
    cursorToSeq: params.cursorToSeq,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    expectedRevisions: params.expectedRevisions,
    expectedSyncedAt: params.expectedSyncedAt,
    expectedScratchpadUpdatedAt: params.expectedScratchpadUpdatedAt,
    plan: validated.plan,
    consumedSignalRunIds: params.consumedSignalRunIds,
    consumedSignalCountsByRunId: params.consumedSignalCountsByRunId,
    assertLease: async (tx) => {
      if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === "function") {
        await assertLeaseHeld(tx, params.lease);
      }
    },
    today: params.today,
    endedBefore: params.endedBefore,
    now: params.now,
  });

  if (committed.outcome === "conflict") {
    return { outcome: "conflict" };
  }

  if (committed.outcome === "rejected") {
    const { runId } = await recordFailedOrRejectedDreamRun(deps.prisma, {
      spaceId: params.spaceId,
      userId: params.userId,
      scope: params.scope,
      botId: params.botId,
      threadId: params.threadId ?? null,
      status: "rejected",
      triggerReason: params.triggerReason,
      rejectReason: committed.rejectReason,
      promptVersion: DREAM_PROMPT_VERSION,
      modelProvider: model.provider,
      modelId: model.id,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      now: params.now,
    });
    return { outcome: "rejected", runId, rejectReason: committed.rejectReason, usage };
  }

  if (committed.status === "applied") {
    await bestEffort(
      "publish memory dream change",
      Promise.resolve(deps.events?.publishSpaceChange?.(params.spaceId, "memory")),
    );
  }

  return {
    outcome: committed.status,
    runId: committed.runId,
    stats: committed.stats,
    beforeRevisions: committed.beforeRevisions,
    afterRevisions: committed.afterRevisions,
    snapshot: committed.snapshot,
    usage,
    cursorFromSeq: params.cursorFromSeq,
    cursorToSeq: params.cursorToSeq,
  };
}
