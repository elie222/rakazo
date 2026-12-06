import type { AgentRuntime, JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import type * as Db from "@rakazo/db";
import { loadSpaceContentKeys, recordUsage, reportJsonColumnOnce } from "@rakazo/db";
import type * as MemoryPkg from "@rakazo/memory";
import {
  commitMemoryDreamRun,
  recordFailedOrRejectedDreamRun,
  runExpiryOnlyMaintenance,
} from "@rakazo/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryDreamServiceDeps } from "./index.js";
import {
  maybeEnqueueBotMemoryDream,
  reconcileMemoryDreams,
  resolveDreamModel,
  runBotMemoryDream,
  runMemoryDreaming,
  runSharedMemoryDream,
} from "./index.js";

const mockState = vi.hoisted(() => ({
  leaseHeld: false,
  memberAccess: true,
  effectiveRole: vi.fn(),
  resolveConnectedRunModel: vi.fn(),
  modelCreditBillingEnabled: vi.fn(async () => false),
}));

vi.mock("@rakazo/db", async (importOriginal) => {
  const actual = await importOriginal<typeof Db>();
  return {
    ...actual,
    loadSpaceContentKeys: vi.fn(async () => undefined),
    recordUsage: vi.fn(async () => undefined),
    reportJsonColumnOnce: vi.fn(),
    memberHasModelAccess: vi.fn(async () => mockState.memberAccess),
    withLease: vi.fn(async (_prisma, key, _options, work) => {
      if (mockState.leaseHeld) {
        throw new actual.LeaseHeldError(key);
      }
      return work({ key, fence: 1, signal: new AbortController().signal });
    }),
  };
});

vi.mock("@rakazo/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof MemoryPkg>();
  class MockMemoryEntryStore {
    async ensureSynced() {
      return undefined;
    }
  }
  return {
    ...actual,
    MemoryEntryStore: MockMemoryEntryStore,
    commitMemoryDreamRun: vi.fn(),
    recordFailedOrRejectedDreamRun: vi.fn(async () => ({ runId: "dream-err-1" })),
    runExpiryOnlyMaintenance: vi.fn(async () => ({ archivedCount: 2 })),
  };
});

vi.mock("../../models/model-roles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../models/model-roles.js")>();
  return {
    ...actual,
    effectiveModelRole: (...args: unknown[]) => mockState.effectiveRole(...args),
  };
});

vi.mock("../../runs/turn/run-model.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runs/turn/run-model.js")>();
  return {
    ...actual,
    modelCreditBillingEnabled: () => mockState.modelCreditBillingEnabled(),
    resolveConnectedRunModel: (...args: unknown[]) => mockState.resolveConnectedRunModel(...args),
  };
});

const NIGHT_NOW = new Date("2026-12-05T03:00:00.000Z");

function fakeRuntime(
  output:
    | string
    | (() => AsyncGenerator<
        Parameters<NonNullable<AgentRuntime["run"]>> extends never ? never : never
      >)
    | {
        capabilities?: Partial<ReturnType<AgentRuntime["describe"]>["capabilities"]>;
        run?: AgentRuntime["run"];
      },
): AgentRuntime {
  const config = typeof output === "string" ? {} : typeof output === "function" ? {} : output;
  const capabilities = {
    streaming: true,
    compaction: true,
    tools: false,
    scripted: false,
    ...config.capabilities,
  };
  return {
    describe: () => ({
      id: capabilities.scripted ? "scripted" : "pi",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities,
    }),
    abort: vi.fn(async () => undefined),
    run:
      config.run ??
      vi.fn<AgentRuntime["run"]>(async function* (request) {
        const usageEvent = {
          type: "usage" as const,
          provider: request.model.provider,
          model: request.model.id,
          inputTokens: 120,
          outputTokens: 45,
          cacheReadTokens: 30,
          accounted: false,
        };
        await request.onUsage?.(usageEvent);
        yield { ...usageEvent, accounted: true };
        yield { type: "done", text: typeof output === "string" ? output : '{"operations":[]}' };
      }),
  };
}

function makeBotEntryRow(
  overrides: Partial<{
    id: string;
    shortId: string;
    scope: string;
    botId: string | null;
    tier: string;
    kind: string;
    topic: string;
    content: string;
    importance: number;
    hitCount: number;
    expiresAt: string | null;
    endsWhen: string | null;
    createdAt: Date;
    updatedAt: Date;
  }> = {},
) {
  const now = new Date("2026-12-01T10:00:00.000Z");
  return {
    id: overrides.id ?? "entry-1",
    spaceId: "space-1",
    userId: "user-1",
    botId: overrides.botId !== undefined ? overrides.botId : "bot-1",
    scope: overrides.scope ?? "bot",
    documentPath: "MEMORY.md",
    authorBotId: null,
    kind: overrides.kind ?? "profile",
    tier: overrides.tier ?? "hot",
    shortId: overrides.shortId ?? "b1",
    topic: overrides.topic ?? "Preferences",
    content: overrides.content ?? "User prefers concise updates.",
    savedDate: "2026-12-01",
    expiresAt: overrides.expiresAt ?? null,
    endsWhen: overrides.endsWhen ?? null,
    importance: overrides.importance ?? 60,
    hitCount: overrides.hitCount ?? 0,
    lastUsedAt: null,
    supersededById: null,
    sourceRunId: null,
    sourceThreadId: null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

function makeMessages(count: number, baseDate = new Date("2026-12-04T12:00:00.000Z")) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `msg-${idx}`,
    seq: idx,
    role: idx % 2 === 0 ? "user" : "bot",
    blocks: [{ kind: "text", text: `Message ${idx} content` }],
    createdAt: new Date(baseDate.getTime() + idx * 60_000),
    steeringMessages: [] as Array<{ id: string }>,
    sourceRuns: [] as Array<{ id: string }>,
  }));
}

function makeCommitResult(
  overrides: {
    outcome?: "applied" | "noop";
    runId?: string;
    stats?: Partial<{
      added: number;
      superseded: number;
      promoted: number;
      demoted: number;
      archived: number;
      retopicked: number;
      scratchpadResolved: number;
      signalsEmitted: number;
      signalsConsumed: number;
    }>;
    beforeRevisions?: Record<string, number>;
    afterRevisions?: Record<string, number>;
  } = {},
) {
  const outcome = overrides.outcome ?? "noop";
  return {
    outcome,
    runId: overrides.runId ?? "dream-run-1",
    status: outcome,
    stats: {
      added: 0,
      superseded: 0,
      promoted: 0,
      demoted: 0,
      archived: 0,
      retopicked: 0,
      scratchpadResolved: 0,
      signalsEmitted: 0,
      signalsConsumed: 0,
      ...overrides.stats,
    },
    beforeRevisions: overrides.beforeRevisions ?? {},
    afterRevisions: overrides.afterRevisions ?? {},
    snapshot: null,
  } as const;
}

const jsonRuntime = (payload: unknown) => fakeRuntime(JSON.stringify(payload));

function makeColdShared(
  count: number,
  customize?: (idx: number) => Partial<Parameters<typeof makeBotEntryRow>[0]>,
) {
  return Array.from({ length: count }, (_, idx) =>
    makeBotEntryRow({
      id: `s-cold-${idx}`,
      shortId: `s${idx + 1}`,
      scope: "user",
      botId: null,
      tier: "cold",
      content: `Shared cold item ${idx + 1}`,
      ...customize?.(idx),
    }),
  );
}

function buildDreamPrisma(
  options: {
    bot?: Partial<{
      id: string;
      spaceId: string;
      userId: string;
      archivedAt: Date | null;
      memoryReview: boolean;
      disabledBuiltinTools: string[];
      thread: { id: string; nextMessageSeq?: number } | null;
      space: { deletingAt: Date | null; pausedAt: Date | null };
    }> | null;
    space?: Partial<{
      id: string;
      createdByUserId: string | null;
      deletingAt: Date | null;
      pausedAt: Date | null;
    }> | null;
    enabledBotExists?: boolean;
    botEntries?: ReturnType<typeof makeBotEntryRow>[];
    sharedEntries?: ReturnType<typeof makeBotEntryRow>[];
    messages?: ReturnType<typeof makeMessages>;
    recentRuns?: Array<{ id: string; status: string; createdAt: Date; cursorToSeq: number | null }>;
    signalRuns?: Array<{
      id: string;
      botId: string | null;
      sharedSignals: string | null;
      createdAt: Date;
    }>;
    scratchpadItems?: Array<{
      id: string;
      title: string;
      status: string;
      notes: string;
      updatedAt: Date;
    }>;
    timezone?: string | null;
    l1Content?: string;
    sharedDocUpdatedAt?: Date;
    sharedDocSyncedAt?: Date | null;
  } = {},
) {
  const botRecord =
    options.bot === null
      ? null
      : {
          id: "bot-1",
          spaceId: "space-1",
          userId: "user-1",
          archivedAt: null,
          memoryReview: true,
          disabledBuiltinTools: [],
          thread: { id: "thread-1", nextMessageSeq: options.messages?.length ?? 10 },
          space: { deletingAt: null, pausedAt: null },
          ...options.bot,
        };
  const spaceRecord =
    options.space === null
      ? null
      : {
          id: "space-1",
          createdByUserId: "user-1",
          deletingAt: null,
          pausedAt: null,
          ...options.space,
        };
  const messageFindMany = vi.fn(
    async (args: {
      where?: { createdAt?: { gte?: Date }; seq?: { gt?: number; lt?: number } };
      orderBy?: { seq?: "asc" | "desc" };
      take?: number;
    }) => {
      let msgs = [...(options.messages ?? makeMessages(10))];
      if (args.where?.createdAt?.gte) {
        const gte = args.where.createdAt.gte;
        msgs = msgs.filter((m) => m.createdAt.getTime() >= gte.getTime());
      }
      if (args.where?.seq?.gt !== undefined) {
        const gt = args.where.seq.gt;
        msgs = msgs.filter((m) => m.seq > gt);
      }
      if (args.where?.seq?.lt !== undefined) {
        const lt = args.where.seq.lt;
        msgs = msgs.filter((m) => m.seq < lt);
      }
      if (args.orderBy?.seq === "desc") {
        msgs.sort((a, b) => b.seq - a.seq);
      } else {
        msgs.sort((a, b) => a.seq - b.seq);
      }
      return msgs.slice(0, args.take ?? msgs.length);
    },
  );

  const prisma = {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
    bot: {
      findFirst: vi.fn(async (args: { where?: { memoryReview?: boolean } }) => {
        if (args.where?.memoryReview === true) {
          return options.enabledBotExists === false ? null : { id: "bot-1" };
        }
        return botRecord;
      }),
      findMany: vi.fn(async (args: { where?: { id?: unknown } }) =>
        args.where?.id || !botRecord ? [] : [botRecord],
      ),
    },
    space: {
      findUnique: vi.fn(async () => spaceRecord),
      findMany: vi.fn(async (args: { where?: { id?: unknown } }) =>
        args.where?.id || !spaceRecord ? [] : [spaceRecord],
      ),
    },
    spaceMember: {
      findUnique: vi.fn(async () => ({ id: "sm-1", userId: "user-1" })),
      findFirst: vi.fn(async () => ({ userId: "user-1" })),
    },
    user: {
      findUnique: vi.fn(async () => ({ timezone: options.timezone ?? "UTC" })),
      findMany: vi.fn(async () => [{ id: "user-1", timezone: options.timezone ?? "UTC" }]),
    },
    memoryDocument: {
      findMany: vi.fn(async () => [
        {
          path: "MEMORY.md",
          content: options.l1Content ?? "## Preferences\n- User prefers concise updates.",
          revision: 3,
          entriesSyncedAt:
            options.sharedDocSyncedAt !== undefined
              ? options.sharedDocSyncedAt
              : new Date("2026-12-04T00:00:00.000Z"),
          updatedAt: options.sharedDocUpdatedAt ?? new Date("2026-12-04T00:00:00.000Z"),
        },
      ]),
      findFirst: vi.fn(async (args: { where?: { OR?: unknown[]; entriesSyncedAt?: null } }) => {
        if (args.where?.entriesSyncedAt === null) {
          return options.sharedDocSyncedAt === null ? { id: "doc-1" } : null;
        }
        if (args.where?.OR) {
          if (options.sharedDocSyncedAt === null) return { id: "doc-1" };
          if (options.sharedDocUpdatedAt) return { id: "doc-1" };
          return null;
        }
        return {
          content: options.l1Content ?? "## Preferences\n- User prefers concise updates.",
        };
      }),
    },
    memoryEntry: {
      findMany: vi.fn(async (args: { where: { scope: string } }) =>
        args.where.scope === "bot"
          ? (options.botEntries ?? [makeBotEntryRow()])
          : (options.sharedEntries ?? []),
      ),
      findFirst: vi.fn(
        async (args: {
          where: {
            scope: string;
            expiresAt?: unknown;
            tier?: string | { not?: string };
            OR?: unknown[];
          };
        }) => {
          const list =
            args.where.scope === "bot" ? (options.botEntries ?? []) : (options.sharedEntries ?? []);
          const filtered = list.filter((e) => {
            if (typeof args.where.tier === "string" && e.tier !== args.where.tier) return false;
            if (
              typeof args.where.tier === "object" &&
              args.where.tier?.not &&
              e.tier === args.where.tier.not
            ) {
              return false;
            }
            return true;
          });
          if (args.where.expiresAt) {
            return filtered.find((e) => e.expiresAt !== null && e.tier !== "archived") ?? null;
          }
          return filtered[0] ?? null;
        },
      ),
    },
    scratchpadItem: {
      findMany: vi.fn(async () => options.scratchpadItems ?? []),
    },
    memoryDreamRun: {
      findMany: vi.fn(async (args: { where: { hasSharedSignals?: boolean } }) => {
        if (args.where.hasSharedSignals) {
          return options.signalRuns ?? [];
        }
        return options.recentRuns ?? [];
      }),
      findFirst: vi.fn(async () => {
        const list = options.recentRuns ?? [];
        return list.find((r) => ["applied", "noop", "reverted"].includes(r.status)) ?? null;
      }),
      count: vi.fn(async () => (options.signalRuns ?? []).length),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    message: {
      findMany: messageFindMany,
    },
    spaceModelRoleChoice: { findMany: vi.fn(async () => []) },
    userModelRoleChoice: { findMany: vi.fn(async () => []) },
    spaceSettingOverride: { findUnique: vi.fn(async () => null) },
    deploymentSettings: { findUnique: vi.fn(async () => null) },
  };

  return { prisma: prisma as unknown as MemoryDreamServiceDeps["prisma"], messageFindMany };
}

function makeDeps(
  prisma: MemoryDreamServiceDeps["prisma"],
  overrides: Partial<MemoryDreamServiceDeps> = {},
): MemoryDreamServiceDeps {
  const jobs: JobPublisher = {
    enqueue: vi.fn(async () => undefined),
    enqueueIn: vi.fn(async () => undefined),
    enqueueManyIn: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  return {
    prisma,
    runtime: fakeRuntime('{"operations":[]}'),
    jobs,
    events: { publishSpaceChange: vi.fn(async () => undefined) },
    secretStore: { load: vi.fn() } as unknown as SecretStore,
    resolveModel: vi.fn(async () => ({ provider: "openai", id: "gpt-4o-mini" })),
    ...overrides,
  };
}

describe("resolveDreamModel", () => {
  beforeEach(() => {
    mockState.leaseHeld = false;
    mockState.memberAccess = true;
    mockState.effectiveRole.mockReset();
    mockState.resolveConnectedRunModel.mockReset();
    mockState.modelCreditBillingEnabled.mockResolvedValue(false);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prefers explicit memory role choice and falls back to backups when primary fails", async () => {
    const { prisma } = buildDreamPrisma();
    mockState.effectiveRole.mockResolvedValue({
      primary: { provider: "anthropic", modelId: "claude-haiku" },
      backups: [{ provider: "openai", modelId: "gpt-4o-mini" }],
      primarySource: "member",
    });
    mockState.resolveConnectedRunModel
      .mockRejectedValueOnce(new Error("primary key missing"))
      .mockResolvedValueOnce({ provider: "openai", id: "gpt-4o-mini", apiKey: "k" });

    const model = await resolveDreamModel(
      {
        prisma,
        runtime: fakeRuntime("{}"),
        secretStore: { load: vi.fn() } as unknown as SecretStore,
      },
      { userId: "user-1", spaceId: "space-1", botId: "bot-1" },
    );

    expect(model).toEqual({ provider: "openai", id: "gpt-4o-mini", apiKey: "k" });
    expect(mockState.resolveConnectedRunModel).toHaveBeenCalledTimes(2);
  });

  it("uses deployment cheapest credit offering when billing is enabled", async () => {
    vi.stubEnv(
      "MODEL_CREDIT_OFFERINGS",
      JSON.stringify({
        defaultOfferingId: "fast",
        offerings: [
          {
            id: "fast",
            connectionId: "conn-1",
            provider: "openrouter",
            modelId: "cheap-model",
            price: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      }),
    );
    const { prisma } = buildDreamPrisma();
    mockState.modelCreditBillingEnabled.mockResolvedValue(true);
    mockState.effectiveRole.mockResolvedValue({
      primary: { provider: "openrouter", modelId: "cheap-model" },
      backups: [],
      primarySource: "deployment",
    });
    mockState.resolveConnectedRunModel.mockResolvedValue({
      provider: "openrouter",
      id: "cheap-model",
      apiKey: "hosted-key",
    });

    const model = await resolveDreamModel(
      {
        prisma,
        runtime: fakeRuntime("{}"),
        secretStore: { load: vi.fn() } as unknown as SecretStore,
        billingEnabled: true,
      },
      { userId: "user-1", spaceId: "space-1" },
    );

    expect(model).toEqual({ provider: "openrouter", id: "cheap-model", apiKey: "hosted-key" });
    expect(mockState.resolveConnectedRunModel).toHaveBeenCalledWith(
      expect.anything(),
      { userId: "user-1", spaceId: "space-1" },
      "openrouter",
      "cheap-model",
      undefined,
      false,
      undefined,
      "credits:fast",
    );
  });

  it("falls back to deps.resolveModel when memory role primary is null and omits botId for shared pass", async () => {
    const { prisma } = buildDreamPrisma();
    mockState.effectiveRole.mockResolvedValue({
      primary: null,
      backups: [],
      primarySource: null,
    });
    const resolveModel = vi.fn(async () => ({ provider: "openai", id: "gpt-4o" }));

    const model = await resolveDreamModel(
      {
        prisma,
        runtime: fakeRuntime("{}"),
        secretStore: { load: vi.fn() } as unknown as SecretStore,
        resolveModel,
      },
      { userId: "user-1", spaceId: "space-1" },
    );

    expect(model).toEqual({ provider: "openai", id: "gpt-4o" });
    expect(resolveModel).toHaveBeenCalledWith({ userId: "user-1", spaceId: "space-1" });
  });

  it("returns null for scripted provider or non-compaction runtime", async () => {
    const { prisma } = buildDreamPrisma();
    mockState.effectiveRole.mockResolvedValue({
      primary: null,
      backups: [],
      primarySource: null,
    });

    const scriptedModel = await resolveDreamModel(
      {
        prisma,
        runtime: fakeRuntime("{}"),
        secretStore: { load: vi.fn() } as unknown as SecretStore,
        resolveModel: async () => ({ provider: "scripted", id: "scripted" }),
      },
      { userId: "user-1", spaceId: "space-1", botId: "bot-1" },
    );
    expect(scriptedModel).toBeNull();

    const noCompaction = await resolveDreamModel(
      {
        prisma,
        runtime: fakeRuntime({ capabilities: { compaction: false, scripted: true } }),
        secretStore: { load: vi.fn() } as unknown as SecretStore,
        resolveModel: async () => ({ provider: "openai", id: "gpt-4o" }),
      },
      { userId: "user-1", spaceId: "space-1", botId: "bot-1" },
    );
    expect(noCompaction).toBeNull();
  });
});

describe("runBotMemoryDream & runMemoryDreaming", () => {
  beforeEach(() => {
    mockState.leaseHeld = false;
    mockState.memberAccess = true;
    mockState.effectiveRole.mockResolvedValue({
      primary: null,
      backups: [],
      primarySource: null,
    });
    vi.mocked(commitMemoryDreamRun).mockReset();
    vi.mocked(recordFailedOrRejectedDreamRun).mockClear();
    vi.mocked(runExpiryOnlyMaintenance).mockClear();
  });

  it("executes Bot Pass end-to-end (applied), records usage, and notifies memory change", async () => {
    const { prisma } = buildDreamPrisma({ messages: makeMessages(12) });
    vi.mocked(commitMemoryDreamRun).mockResolvedValue(
      makeCommitResult({
        outcome: "applied",
        stats: { added: 1 },
        beforeRevisions: { "bot:MEMORY.md": 3 },
        afterRevisions: { "bot:MEMORY.md": 4 },
      }),
    );
    const deps = makeDeps(prisma, {
      runtime: fakeRuntime(
        JSON.stringify({
          operations: [{ op: "add", kind: "profile", topic: "Work", content: "Works in PST." }],
          sharedSignals: [],
        }),
      ),
    });

    const result = await runMemoryDreaming(deps, {
      spaceId: "space-1",
      scope: "bot",
      botId: "bot-1",
      triggerReason: "nightly",
      now: NIGHT_NOW,
    });

    expect(result).toMatchObject({
      outcome: "applied",
      runId: "dream-run-1",
      cursorFromSeq: -1,
      cursorToSeq: 11,
      usage: { inputTokens: 120, outputTokens: 45, cacheReadTokens: 30 },
    });
    expect(commitMemoryDreamRun).toHaveBeenCalledOnce();
    expect(deps.events?.publishSpaceChange).toHaveBeenCalledWith("space-1", "memory");
    expect(deps.jobs?.enqueue).not.toHaveBeenCalled();
  });

  it("chains memory.dream(scope=user) when Bot Pass returns noop with sharedSignals", async () => {
    const sharedEntry = makeBotEntryRow({
      id: "shared-1",
      shortId: "s1",
      scope: "user",
      botId: null,
      content: "Office move pending.",
      endsWhen: "Office move completes",
    });
    const { prisma } = buildDreamPrisma({
      messages: makeMessages(10),
      sharedEntries: [sharedEntry],
    });
    vi.mocked(commitMemoryDreamRun).mockResolvedValue(
      makeCommitResult({
        runId: "dream-run-2",
        stats: { signalsEmitted: 1 },
        beforeRevisions: { "bot:MEMORY.md": 3 },
        afterRevisions: { "bot:MEMORY.md": 3 },
      }),
    );
    const deps = makeDeps(prisma, {
      runtime: fakeRuntime(
        JSON.stringify({
          operations: [],
          sharedSignals: [
            {
              targetShortId: "s1",
              kind: "resolved",
              evidence: "User confirmed move completed yesterday.",
              observedDate: "2026-12-04",
            },
          ],
        }),
      ),
    });

    const result = await runBotMemoryDream(deps, {
      spaceId: "space-1",
      botId: "bot-1",
      triggerReason: "nightly",
      now: NIGHT_NOW,
    });

    expect(result.outcome).toBe("noop");
    expect(deps.jobs?.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "memory.dream",
        payload: { spaceId: "space-1", scope: "user", triggerReason: "nightly" },
      }),
    );
  });

  it("records rejected status without advancing cursor when validator blocks user-scope write", async () => {
    const { prisma } = buildDreamPrisma({ messages: makeMessages(10) });
    const deps = makeDeps(prisma, {
      runtime: fakeRuntime(
        JSON.stringify({
          operations: [{ op: "add", scope: "user", content: "Illegal cross-scope write" }],
        }),
      ),
    });

    const result = await runBotMemoryDream(deps, {
      spaceId: "space-1",
      botId: "bot-1",
      triggerReason: "nightly",
      now: NIGHT_NOW,
    });

    expect(result).toMatchObject({
      outcome: "rejected",
      rejectReason: "forbidden_user_scope_write",
    });
    expect(commitMemoryDreamRun).not.toHaveBeenCalled();
    expect(recordFailedOrRejectedDreamRun).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        status: "rejected",
        rejectReason: "forbidden_user_scope_write",
      }),
    );
  });

  it("records failed status without advancing cursor when runtime throws", async () => {
    const { prisma } = buildDreamPrisma({ messages: makeMessages(10) });
    const deps = makeDeps(prisma, {
      runtime: fakeRuntime({
        run: vi.fn<AgentRuntime["run"]>(async function* () {
          yield { type: "thinking" as const, active: true };
          throw new Error("Upstream rate limit");
        }),
      }),
    });

    const result = await runBotMemoryDream(deps, {
      spaceId: "space-1",
      botId: "bot-1",
      triggerReason: "nightly",
      now: NIGHT_NOW,
    });

    expect(result).toMatchObject({ outcome: "failed", error: "Upstream rate limit" });
    expect(commitMemoryDreamRun).not.toHaveBeenCalled();
    expect(recordFailedOrRejectedDreamRun).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ status: "failed" }),
    );
  });

  it("defers persisting failed run row during intermediate retry attempts", async () => {
    const { prisma } = buildDreamPrisma({ messages: makeMessages(10) });
    const deps = makeDeps(prisma, {
      runtime: fakeRuntime({
        run: vi.fn<AgentRuntime["run"]>(async function* () {
          yield { type: "thinking" as const, active: true };
          throw new Error("Transient upstream outage");
        }),
      }),
    });

    const result = await runBotMemoryDream(deps, {
      spaceId: "space-1",
      botId: "bot-1",
      triggerReason: "nightly",
      deferFailureRecord: true,
      now: NIGHT_NOW,
    });

    expect(result).toMatchObject({
      outcome: "failed",
      runId: null,
      error: "Transient upstream outage",
    });
    expect(recordFailedOrRejectedDreamRun).not.toHaveBeenCalled();
  });

  it("performs zero DB writes on dryRun: true", async () => {
    const { prisma } = buildDreamPrisma({ messages: makeMessages(10) });
    const deps = makeDeps(prisma, {
      runtime: fakeRuntime(
        JSON.stringify({
          operations: [{ op: "add", topic: "Test", content: "Dry run note." }],
        }),
      ),
    });

    const result = await runBotMemoryDream(deps, {
      spaceId: "space-1",
      botId: "bot-1",
      triggerReason: "eval",
      force: true,
      dryRun: true,
      now: NIGHT_NOW,
    });

    expect(result).toMatchObject({
      outcome: "dry_run",
      valid: true,
      cursorFromSeq: -1,
      cursorToSeq: 9,
    });
    expect(commitMemoryDreamRun).not.toHaveBeenCalled();
    expect(recordFailedOrRejectedDreamRun).not.toHaveBeenCalled();
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it("runs zero-token expiry_only maintenance when gate returns expiry_only", async () => {
    const expiredEntry = makeBotEntryRow({
      expiresAt: "2026-12-01",
    });
    const { prisma } = buildDreamPrisma({
      botEntries: [expiredEntry],
      messages: [],
    });
    const runtime = fakeRuntime("{}");
    const deps = makeDeps(prisma, { runtime });

    const result = await runBotMemoryDream(deps, {
      spaceId: "space-1",
      botId: "bot-1",
      triggerReason: "nightly",
      now: new Date("2026-12-05T12:00:00.000Z"),
    });

    expect(result).toEqual({ outcome: "expiry_only", archivedCount: 2 });
    expect(runExpiryOnlyMaintenance).toHaveBeenCalledOnce();
    expect(runtime.run).not.toHaveBeenCalled();
    expect(deps.events?.publishSpaceChange).toHaveBeenCalledWith("space-1", "memory");
  });

  it("skips when remember tool is disabled or lease is held", async () => {
    const { prisma } = buildDreamPrisma({
      bot: { disabledBuiltinTools: ["remember"] },
    });
    const disabledResult = await runBotMemoryDream(makeDeps(prisma), {
      spaceId: "space-1",
      botId: "bot-1",
      triggerReason: "nightly",
      now: NIGHT_NOW,
    });
    expect(disabledResult).toEqual({ outcome: "skipped", reason: "remember_tool_disabled" });

    mockState.leaseHeld = true;
    const lockedResult = await runBotMemoryDream(makeDeps(buildDreamPrisma().prisma), {
      spaceId: "space-1",
      botId: "bot-1",
      triggerReason: "nightly",
      now: NIGHT_NOW,
    });
    expect(lockedResult).toEqual({ outcome: "locked" });
  });

  it("uses 7d cold-start query and stops before waiting messages", async () => {
    const msgs = makeMessages(10);
    msgs[9]!.steeringMessages = [{ id: "steer-1" }];
    const { prisma, messageFindMany } = buildDreamPrisma({
      messages: msgs,
      recentRuns: [],
    });
    const deps = makeDeps(prisma, {
      runtime: fakeRuntime(JSON.stringify({ operations: [] })),
    });
    vi.mocked(commitMemoryDreamRun).mockResolvedValue(makeCommitResult({ runId: "dream-cold-1" }));

    const result = await runBotMemoryDream(deps, {
      spaceId: "space-1",
      botId: "bot-1",
      triggerReason: "eval",
      force: true,
      now: NIGHT_NOW,
    });

    expect(messageFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          createdAt: { gte: expect.any(Date) },
        }),
        orderBy: { seq: "desc" },
        take: 100,
      }),
    );
    expect(result).toMatchObject({ outcome: "noop", cursorFromSeq: -1, cursorToSeq: 8 });
  });

  it("keeps cold-start cutoff after failed first run and anchors cursor when 0 recent messages exist", async () => {
    const oldMessages = makeMessages(5, new Date("2026-10-01T12:00:00.000Z"));
    const { prisma, messageFindMany } = buildDreamPrisma({
      messages: oldMessages,
      recentRuns: [
        {
          id: "failed-1",
          status: "failed",
          createdAt: new Date("2026-11-01T03:00:00.000Z"),
          cursorToSeq: null,
        },
      ],
    });
    vi.mocked(commitMemoryDreamRun).mockResolvedValue(
      makeCommitResult({ runId: "dream-anchor-1" }),
    );

    const result = await runBotMemoryDream(
      makeDeps(prisma, { runtime: fakeRuntime(JSON.stringify({ operations: [] })) }),
      {
        spaceId: "space-1",
        botId: "bot-1",
        triggerReason: "eval",
        force: true,
        now: NIGHT_NOW,
      },
    );

    expect(messageFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ createdAt: { gte: expect.any(Date) } }),
      }),
    );
    expect(result).toMatchObject({ outcome: "noop", cursorFromSeq: -1, cursorToSeq: 4 });
  });

  it("handles commit rejected (critical_l1_budget_exceeded) and does not false-fail on chunk text containing failure prefix", async () => {
    const spUpdated = new Date("2026-12-04T08:00:00.000Z");
    const { prisma } = buildDreamPrisma({
      messages: makeMessages(10),
      scratchpadItems: [
        { id: "sp-1", title: "Follow up", status: "open", notes: "", updatedAt: spUpdated },
      ],
    });
    vi.mocked(commitMemoryDreamRun).mockResolvedValue({
      outcome: "rejected",
      rejectReason: "critical_l1_budget_exceeded",
    });

    const chunkedRuntime = fakeRuntime({
      run: vi.fn<AgentRuntime["run"]>(async function* () {
        const json = JSON.stringify({
          operations: [
            {
              op: "add",
              topic: "Notes",
              content: "I hit a problem: solved it.",
              importance: "critical",
            },
            { op: "resolve_scratchpad", id: "sp-1", status: "done" },
          ],
        });
        const idx = json.indexOf("I hit a problem:");
        yield { type: "text", text: json.slice(0, idx) };
        yield { type: "text", text: json.slice(idx) };
        yield { type: "done", text: json };
      }),
    });

    const result = await runBotMemoryDream(makeDeps(prisma, { runtime: chunkedRuntime }), {
      spaceId: "space-1",
      botId: "bot-1",
      triggerReason: "nightly",
      now: NIGHT_NOW,
    });

    expect(commitMemoryDreamRun).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        expectedScratchpadUpdatedAt: { "sp-1": spUpdated },
        assertLease: expect.any(Function),
      }),
    );
    expect(result).toMatchObject({
      outcome: "rejected",
      rejectReason: "critical_l1_budget_exceeded",
    });
    expect(recordFailedOrRejectedDreamRun).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        status: "rejected",
        rejectReason: "critical_l1_budget_exceeded",
      }),
    );
  });

  it("caps cold readOnlySharedEntries in Bot Pass while prioritizing endsWhen entries", async () => {
    const sharedCold = makeColdShared(120, (i) => (i === 115 ? { endsWhen: "Q1 ends" } : {}));
    const { prisma } = buildDreamPrisma({
      messages: makeMessages(10),
      sharedEntries: sharedCold,
    });
    const runtime = jsonRuntime({
      operations: [],
      sharedSignals: [
        {
          targetShortId: "s116",
          kind: "resolved",
          evidence: "Q1 ended.",
          observedDate: "2026-12-04",
        },
      ],
    });
    vi.mocked(commitMemoryDreamRun).mockResolvedValue(
      makeCommitResult({ runId: "dream-cap-1", stats: { signalsEmitted: 1 } }),
    );

    const result = await runBotMemoryDream(makeDeps(prisma, { runtime }), {
      spaceId: "space-1",
      botId: "bot-1",
      triggerReason: "nightly",
      now: NIGHT_NOW,
    });

    expect(result.outcome).toBe("noop");
    const runCall = vi.mocked(runtime.run).mock.calls[0]?.[0];
    expect(runCall?.prompt).toContain("[s116]");
    expect(runCall?.prompt).not.toContain("[s99]");
    const roSection =
      runCall?.prompt.match(
        /<readonly_shared_memories>([\s\S]*?)<\/readonly_shared_memories>/,
      )?.[1] ?? "";
    const roMatches = roSection.match(/^- \[s\d+\]/gm) ?? [];
    expect(roMatches).toHaveLength(100);
  });
});

describe("runSharedMemoryDream", () => {
  beforeEach(() => {
    mockState.leaseHeld = false;
    mockState.memberAccess = true;
    mockState.effectiveRole.mockResolvedValue({
      primary: null,
      backups: [],
      primarySource: null,
    });
    vi.mocked(commitMemoryDreamRun).mockReset();
  });

  it("reads zero Message rows, consumes pending signals atomically, and skips reverted signals via query filter", async () => {
    const sharedEntry = makeBotEntryRow({
      id: "shared-1",
      shortId: "s1",
      scope: "user",
      botId: null,
      content: "Q4 freeze starts Dec 10.",
      endsWhen: "Freeze ends",
    });
    const { prisma, messageFindMany } = buildDreamPrisma({
      sharedEntries: [sharedEntry],
      signalRuns: [
        {
          id: "bot-dream-1",
          botId: "bot-1",
          sharedSignals: JSON.stringify([
            {
              targetShortId: "s1",
              kind: "resolved",
              evidence: "User confirmed freeze ended.",
              observedDate: "2026-12-04",
            },
          ]),
          createdAt: new Date("2026-12-05T02:30:00.000Z"),
        },
      ],
    });
    vi.mocked(commitMemoryDreamRun).mockResolvedValue(
      makeCommitResult({
        outcome: "applied",
        runId: "shared-dream-1",
        stats: { archived: 1, signalsConsumed: 1 },
        beforeRevisions: { "user:MEMORY.md": 3 },
        afterRevisions: { "user:MEMORY.md": 4 },
      }),
    );

    const deps = makeDeps(prisma, {
      runtime: fakeRuntime(
        JSON.stringify({
          operations: [{ op: "archive", shortId: "s1", reason: "Freeze ended per bot-1 signal" }],
        }),
      ),
    });

    vi.mocked(reportJsonColumnOnce).mockClear();
    const result = await runSharedMemoryDream(deps, {
      spaceId: "space-1",
      triggerReason: "nightly",
      now: NIGHT_NOW,
    });

    expect(result.outcome).toBe("applied");
    expect(messageFindMany).not.toHaveBeenCalled();
    expect(prisma.memoryDreamRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          scope: "bot",
          status: { in: ["applied", "noop"] },
          hasSharedSignals: true,
          sharedSignalsConsumedAt: null,
        }),
      }),
    );
    expect(commitMemoryDreamRun).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        scope: "user",
        botId: null,
        consumedSignalRunIds: ["bot-dream-1"],
        consumedSignalCountsByRunId: { "bot-dream-1": 1 },
      }),
    );
  });

  it("prioritizes pendingSignals cold targets past 100-entry cap and marks malformed signals consumed", async () => {
    const sharedCold = makeColdShared(120);
    const { prisma } = buildDreamPrisma({
      sharedEntries: sharedCold,
      signalRuns: [
        {
          id: "empty-signal-1",
          botId: "bot-1",
          sharedSignals: null,
          createdAt: new Date("2026-12-05T01:45:00.000Z"),
        },
        {
          id: "malformed-1",
          botId: "bot-1",
          sharedSignals: "{not-valid-json",
          createdAt: new Date("2026-12-05T02:00:00.000Z"),
        },
        {
          id: "valid-1",
          botId: "bot-1",
          sharedSignals: JSON.stringify([
            {
              targetShortId: "s115",
              kind: "resolved",
              evidence: "Resolved on Dec 4.",
              observedDate: "2026-12-04",
            },
          ]),
          createdAt: new Date("2026-12-05T02:30:00.000Z"),
        },
      ],
    });
    vi.mocked(commitMemoryDreamRun).mockResolvedValue(
      makeCommitResult({
        outcome: "applied",
        runId: "shared-dream-2",
        stats: { archived: 1, signalsConsumed: 1 },
      }),
    );

    vi.mocked(reportJsonColumnOnce).mockClear();
    const result = await runSharedMemoryDream(
      makeDeps(prisma, {
        runtime: jsonRuntime({
          operations: [{ op: "archive", shortId: "s115", reason: "Resolved" }],
        }),
      }),
      { spaceId: "space-1", triggerReason: "nightly", now: NIGHT_NOW },
    );

    expect(result.outcome).toBe("applied");
    expect(reportJsonColumnOnce).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        table: "memory_dream_runs",
        column: "sharedSignals",
        id: "empty-signal-1",
      }),
    );
    expect(prisma.memoryDreamRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ["empty-signal-1", "malformed-1"] } }),
        data: { sharedSignalsConsumedAt: NIGHT_NOW },
      }),
    );
    expect(commitMemoryDreamRun).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        consumedSignalRunIds: ["valid-1"],
        consumedSignalCountsByRunId: { "valid-1": 1 },
      }),
    );
  });

  it("pauses shared pass when all bots have memoryReview disabled", async () => {
    const { prisma } = buildDreamPrisma({ enabledBotExists: false });
    vi.mocked(reportJsonColumnOnce).mockClear();
    const result = await runSharedMemoryDream(makeDeps(prisma), {
      spaceId: "space-1",
      triggerReason: "nightly",
      now: NIGHT_NOW,
    });
    expect(result).toEqual({ outcome: "skipped", reason: "no_enabled_bot" });
  });
});

describe("reconcileMemoryDreams", () => {
  it("enqueues eligible bot and space jobs in night window and skips idle ones", async () => {
    const { prisma } = buildDreamPrisma({
      messages: makeMessages(12),
      signalRuns: [
        {
          id: "bot-dream-1",
          botId: "bot-1",
          sharedSignals: "[]",
          createdAt: NIGHT_NOW,
        },
      ],
    });
    const enqueue = vi.fn(async () => undefined);
    const jobs = { enqueue } as unknown as JobPublisher;

    const result = await reconcileMemoryDreams({
      prisma,
      jobs,
      now: NIGHT_NOW,
      pageSize: 50,
    });

    expect(result).toEqual({ botJobsQueued: 1, sharedJobsQueued: 1 });
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "memory.dream",
        payload: { spaceId: "space-1", scope: "bot", botId: "bot-1", triggerReason: "nightly" },
      }),
    );
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "memory.dream",
        payload: { spaceId: "space-1", scope: "user", triggerReason: "nightly" },
      }),
    );

    const idle = buildDreamPrisma({
      messages: [],
      botEntries: [],
      sharedEntries: [],
      signalRuns: [],
    });
    const idleEnqueue = vi.fn(async () => undefined);
    const idleResult = await reconcileMemoryDreams({
      prisma: idle.prisma,
      jobs: { enqueue: idleEnqueue } as unknown as JobPublisher,
      now: NIGHT_NOW,
      pageSize: 50,
    });
    expect(idleResult).toEqual({ botJobsQueued: 0, sharedJobsQueued: 0 });
    expect(idleEnqueue).not.toHaveBeenCalled();
  });

  it("detects unsynced shared MemoryDocument edits and skips L1 decryption outside night window when idle", async () => {
    const unsyncedSpace = buildDreamPrisma({
      messages: [],
      botEntries: [],
      sharedEntries: [],
      signalRuns: [],
      sharedDocSyncedAt: null,
      recentRuns: [
        {
          id: "prev-1",
          status: "applied",
          createdAt: new Date("2026-12-04T03:00:00.000Z"),
          cursorToSeq: null,
        },
      ],
    });
    const enqueue = vi.fn(async () => undefined);
    const result = await reconcileMemoryDreams({
      prisma: unsyncedSpace.prisma,
      jobs: { enqueue } as unknown as JobPublisher,
      now: NIGHT_NOW,
      pageSize: 50,
    });

    expect(result).toEqual({ botJobsQueued: 0, sharedJobsQueued: 1 });
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "memory.dream",
        payload: { spaceId: "space-1", scope: "user", triggerReason: "nightly" },
      }),
    );

    const daytimeIdle = buildDreamPrisma({
      messages: [],
      bot: { thread: { id: "thread-1", nextMessageSeq: 5 } },
      recentRuns: [
        {
          id: "prev-bot",
          status: "applied",
          createdAt: new Date("2026-12-05T03:00:00.000Z"),
          cursorToSeq: 4,
        },
      ],
      botEntries: [],
      sharedEntries: [],
      signalRuns: [],
    });
    const dayEnqueue = vi.fn(async () => undefined);
    vi.mocked(loadSpaceContentKeys).mockClear();
    const dayResult = await reconcileMemoryDreams({
      prisma: daytimeIdle.prisma,
      jobs: { enqueue: dayEnqueue } as unknown as JobPublisher,
      now: new Date("2026-12-05T15:00:00.000Z"),
      pageSize: 50,
    });
    expect(dayResult).toEqual({ botJobsQueued: 0, sharedJobsQueued: 0 });
    expect(loadSpaceContentKeys).not.toHaveBeenCalled();
  });

  it("does not re-trigger Shared Pass after expiry_only projection (updatedAt === entriesSyncedAt > lastRun)", async () => {
    const day1RunAt = new Date("2026-12-04T02:00:00.000Z");
    const day2ExpiryAt = new Date("2026-12-05T02:00:00.000Z");
    const day2CheckAt = new Date("2026-12-05T03:00:00.000Z");
    const archivedByExpiryOnly = makeBotEntryRow({
      id: "shared-expired-1",
      shortId: "s1",
      scope: "user",
      botId: null,
      tier: "archived",
      createdAt: new Date("2026-11-20T10:00:00.000Z"),
      updatedAt: day2ExpiryAt,
    });
    const { prisma } = buildDreamPrisma({
      messages: [],
      sharedEntries: [archivedByExpiryOnly],
      signalRuns: [],
      sharedDocUpdatedAt: day2ExpiryAt,
      sharedDocSyncedAt: day2ExpiryAt,
      recentRuns: [
        {
          id: "prev-shared-1",
          status: "applied",
          createdAt: day1RunAt,
          cursorToSeq: null,
        },
      ],
    });
    const enqueue = vi.fn(async () => undefined);
    const reconcileResult = await reconcileMemoryDreams({
      prisma,
      jobs: { enqueue } as unknown as JobPublisher,
      now: day2CheckAt,
      pageSize: 50,
    });
    expect(reconcileResult).toEqual({ botJobsQueued: 0, sharedJobsQueued: 0 });
    expect(enqueue).not.toHaveBeenCalled();

    const runtime = fakeRuntime(JSON.stringify({ operations: [], sharedSignals: [] }));
    const serviceResult = await runSharedMemoryDream(makeDeps(prisma, { runtime }), {
      spaceId: "space-1",
      triggerReason: "nightly",
      now: day2CheckAt,
    });
    expect(serviceResult).toEqual({ outcome: "skipped", reason: "no_shared_changes" });
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it("ignores waiting active-run and steering messages when counting pending bot messages", async () => {
    // Without waiting exclusion, 12 >= 10 messages would enqueue; blocking at seq 2 leaves prefix 2 < 10.
    const coldBlocked = makeMessages(12);
    coldBlocked[2]!.sourceRuns = [{ id: "active-run-1" }];
    const enqueueColdBlocked = vi.fn(async () => undefined);
    expect(
      await reconcileMemoryDreams({
        prisma: buildDreamPrisma({ messages: coldBlocked, botEntries: [], sharedEntries: [] })
          .prisma,
        jobs: { enqueue: enqueueColdBlocked } as unknown as JobPublisher,
        now: NIGHT_NOW,
        pageSize: 50,
      }),
    ).toEqual({ botJobsQueued: 0, sharedJobsQueued: 0 });
    expect(enqueueColdBlocked).not.toHaveBeenCalled();

    // Cold start with 14 completed messages and only the tail waiting still enqueues.
    const coldTailWaiting = makeMessages(15);
    coldTailWaiting[14]!.sourceRuns = [{ id: "active-run-2" }];
    const enqueueColdTail = vi.fn(async () => undefined);
    expect(
      await reconcileMemoryDreams({
        prisma: buildDreamPrisma({ messages: coldTailWaiting, botEntries: [], sharedEntries: [] })
          .prisma,
        jobs: { enqueue: enqueueColdTail } as unknown as JobPublisher,
        now: NIGHT_NOW,
        pageSize: 50,
      }),
    ).toEqual({ botJobsQueued: 1, sharedJobsQueued: 0 });
    expect(enqueueColdTail).toHaveBeenCalledOnce();

    // Incremental with 10 new messages after cursorToSeq=4, where the first (seq 5) has pending steering.
    const incWaiting = makeMessages(15);
    incWaiting[5]!.steeringMessages = [{ id: "steer-pending-1" }];
    const enqueueInc = vi.fn(async () => undefined);
    expect(
      await reconcileMemoryDreams({
        prisma: buildDreamPrisma({
          messages: incWaiting,
          bot: { thread: { id: "thread-1", nextMessageSeq: 15 } },
          recentRuns: [
            {
              id: "prev-bot-1",
              status: "applied",
              createdAt: new Date("2026-12-03T03:00:00.000Z"),
              cursorToSeq: 4,
            },
          ],
          botEntries: [],
          sharedEntries: [],
        }).prisma,
        jobs: { enqueue: enqueueInc } as unknown as JobPublisher,
        now: NIGHT_NOW,
        pageSize: 50,
      }),
    ).toEqual({ botJobsQueued: 0, sharedJobsQueued: 0 });
    expect(enqueueInc).not.toHaveBeenCalled();
  });

  it("enqueues immediate post-run bot dreaming when gate passes and skips disabled bots", async () => {
    const enqueue = vi.fn(async () => undefined);
    const queued = await maybeEnqueueBotMemoryDream(
      {
        prisma: buildDreamPrisma({ messages: makeMessages(12) }).prisma,
        jobs: { enqueue } as unknown as JobPublisher,
        billingEnabled: false,
        now: NIGHT_NOW,
      },
      {
        id: "bot-1",
        spaceId: "space-1",
        userId: "user-1",
        disabledBuiltinTools: [],
        thread: { id: "thread-1", nextMessageSeq: 12 },
      },
    );
    expect(queued).toBe(true);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "memory.dream",
        payload: { spaceId: "space-1", scope: "bot", botId: "bot-1", triggerReason: "nightly" },
      }),
    );

    const disabledEnqueue = vi.fn(async () => undefined);
    expect(
      await maybeEnqueueBotMemoryDream(
        {
          prisma: buildDreamPrisma().prisma,
          jobs: { enqueue: disabledEnqueue } as unknown as JobPublisher,
          now: NIGHT_NOW,
        },
        {
          id: "bot-1",
          spaceId: "space-1",
          userId: "user-1",
          disabledBuiltinTools: ["remember"],
          thread: { id: "thread-1", nextMessageSeq: 12 },
        },
      ),
    ).toBe(false);
    expect(disabledEnqueue).not.toHaveBeenCalled();
  });
});
