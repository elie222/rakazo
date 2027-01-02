import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withModelRoles } from "../../models/model-roles.test-support.js";
import { serializeModelSecret } from "../../models/model-secret.js";
import { OAUTH_RECONNECT_REQUIRED_ERROR } from "../../runtime/pi/models/pi-oauth.js";
import { promptVersion } from "../assembly/prompt-version.js";
import { isTerminalModelSetupError } from "../turn/run-model.js";
import { createRunExecutor } from "./executor.js";
import { executorDeps, fakeRuntime } from "./executor.test-support.js";

vi.mock("../../computers/computer-lifecycle.js", async (importOriginal) =>
  (await import("./executor.test-support.js")).fakeComputerLifecycle(importOriginal, {
    fenced: ["screen"],
    renewComputerExecutionLease: async () => true,
  }),
);

const USER_ID = "user-1";
const PRIMARY = { provider: "openai-codex", modelId: "gpt-6-luna" };
const BACKUP = { provider: "openrouter", modelId: "openai/gpt-4o" };
const stamp = new Date("2026-08-30T00:00:00.000Z");

type Credential = {
  id: string;
  userId: string;
  provider: string;
  label: string;
  secretId: string;
  supportsImages: boolean;
  createdAt: Date;
  updatedAt: Date;
};
type ProviderFilter = string | { in: string[] };

const matchesProvider = (filter: ProviderFilter | undefined, provider: string) =>
  filter === undefined ||
  (typeof filter === "string" ? filter === provider : filter.in.includes(provider));

function connection(provider: string, secretId: string): Credential {
  return {
    id: `credential-${provider}`,
    userId: USER_ID,
    provider,
    label: provider,
    secretId,
    supportsImages: false,
    createdAt: stamp,
    updatedAt: stamp,
  };
}

const plaintexts: Record<string, string> = {
  "secret-primary": serializeModelSecret({
    kind: "oauth",
    credential: { type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: 1 },
  }),
  "secret-backup": serializeModelSecret({ kind: "api_key", key: "fake-backup-key" }),
};

/**
 * Runs one unpinned turn for a member whose main model is PRIMARY with BACKUP after it.
 * `primaryConnected` keeps PRIMARY's connection; `backupConnected` keeps BACKUP's.
 */
async function runTurn({
  primary = PRIMARY,
  primarySecret = plaintexts["secret-primary"],
  primaryConnected,
  backupConnected = true,
  creditPrimary = false,
  disconnectAfterSelection = false,
  delayVersion = false,
}: {
  primary?: typeof PRIMARY & { credentialId?: string };
  primarySecret?: string;
  primaryConnected: boolean;
  backupConnected?: boolean;
  creditPrimary?: boolean;
  disconnectAfterSelection?: boolean;
  delayVersion?: boolean;
}) {
  if (creditPrimary)
    vi.stubEnv(
      "MODEL_CREDIT_OFFERINGS",
      JSON.stringify({
        defaultOfferingId: "approved",
        offerings: [
          {
            id: "approved",
            connectionId: "missing-operator-key",
            provider: BACKUP.provider,
            modelId: BACKUP.modelId,
            price: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      }),
    );
  const run: Record<string, unknown> = {
    id: "run-1",
    botId: "bot-1",
    threadId: "thread-1",
    taskId: "task-1",
    spaceId: "space-1",
    userId: USER_ID,
    status: "queued",
    createdAt: new Date(),
    trigger: "user",
    leaseFence: 0,
  };
  const state = {
    credentials: [
      ...(primaryConnected ? [connection(primary.provider, "secret-primary")] : []),
      ...(backupConnected ? [connection(BACKUP.provider, "secret-backup")] : []),
    ],
    secrets: ["secret-primary", "secret-backup"].map((id) => ({
      id,
      userId: USER_ID,
      spaceId: null,
      kind: "model",
      ciphertext: `cipher-${id}`,
    })),
  };
  const credentialsFor = (where: { userId?: string; provider?: ProviderFilter }) =>
    state.credentials.filter(
      (row) => row.userId === where.userId && matchesProvider(where.provider, row.provider),
    );
  const tx = {
    userModelCredential: {
      findFirst: vi.fn(
        async (args: { where: { id: string } }) =>
          state.credentials.find((row) => row.id === args.where.id) ?? null,
      ),
      delete: vi.fn(async (args: { where: { id: string } }) => {
        const index = state.credentials.findIndex((row) => row.id === args.where.id);
        return index < 0 ? null : state.credentials.splice(index, 1)[0];
      }),
      count: vi.fn(async () => 0),
    },
    userVoiceCredential: { count: vi.fn(async () => 0) },
    $executeRaw: vi.fn(async () => 0),
    secret: {
      findFirst: vi.fn(
        async (args: { where: { id: string } }) =>
          state.secrets.find((row) => row.id === args.where.id) ?? null,
      ),
      findUnique: vi.fn(
        async (args: { where: { id: string } }) =>
          state.secrets.find((row) => row.id === args.where.id) ?? null,
      ),
      deleteMany: vi.fn(async (args: { where: { id: string } }) => {
        state.secrets = state.secrets.filter((row) => row.id !== args.where.id);
        return { count: 1 };
      }),
      update: vi.fn(async () => null),
    },
  };
  const gate = deferred();
  let request: AgentRunRequest | undefined;
  const runtimeRun = vi.fn(async function* (next: AgentRunRequest) {
    request = next;
    next.onResponseStage?.("model_request");
    gate.resolve();
    yield { type: "done" as const, text: "Done" };
  });
  const prisma = withModelRoles(
    {
      $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
      user: { findUnique: vi.fn(async () => null) },
      spaceMember: {
        findUnique: async () => ({
          id: "member-1",
          member: {
            role: "owner",
            organization: {
              modelCredits: { mode: "credits", balanceMicros: 1_000_000n, byokFreeUntil: null },
              billing: null,
            },
          },
        }),
      },
      run: {
        findUnique: vi.fn(async () => ({ ...run })),
        findUniqueOrThrow: vi.fn(async (args?: { select?: { prompt?: boolean } }) =>
          args?.select?.prompt ? { id: "task-1", prompt: "hello" } : { ...run },
        ),
        findFirst: vi.fn(async () => ({
          bot: { notifyOnFinish: false },
          thread: { groupId: null },
        })),
        updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          if (delayVersion && data.promptVersion) await gate.promise;
          Object.assign(run, data);
          return { count: 1 };
        }),
      },
      chatGroup: { findMany: vi.fn(async () => []) },
      bot: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "bot-1",
          name: "Assistant",
          title: "Assistant",
          description: "Test assistant",
          modelProvider: disconnectAfterSelection ? primary.provider : null,
          modelId: disconnectAfterSelection ? primary.modelId : null,
          thinkingLevel: null,
          computerId: "computer-1",
          computerSwitching: false,
          memoryScope: null,
          computer: { id: "computer-1", scope: "dedicated" },
        })),
        findMany: vi.fn(async () => []),
      },
      attempt: {
        create: vi.fn(async () => ({ id: "attempt-1" })),
        update: vi.fn(),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      thread: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "thread-1",
          groupId: null,
          historyCompactionSummary: null,
          historyCompactedUpToSeq: null,
          nextMessageSeq: 2,
        })),
      },
      steeringMessage: {
        findMany: vi.fn(async () => []),
      },
      message: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
        findFirst: vi.fn(async () => null),
      },

      computer: { updateMany: vi.fn(async () => ({ count: 1 })) },
      connection: { findMany: vi.fn(async () => []) },
      userModelPreference: {
        findMany: vi.fn(async () => []),
        findFirst: vi.fn(async () => null),
      },
      userModelCredential: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(
          async ({ where }: { where: { userId?: string; provider?: ProviderFilter } }) =>
            credentialsFor(where),
        ),
        findFirst: vi.fn(
          async ({
            where,
          }: {
            where: { id?: string; userId: string; provider?: ProviderFilter };
          }) => {
            const credential = credentialsFor(where).find(
              (row) => !where.id || row.id === where.id,
            );
            return credential ? { ...credential, userPreferences: [] } : null;
          },
        ),
      },
      secret: {
        findMany: vi.fn(async () => []),
        findFirst: vi.fn(
          async (args: { where: { id: string } }) =>
            state.secrets.find((row) => row.id === args.where.id) ?? null,
        ),
      },
      deploymentSettings: { findUnique: vi.fn(async () => null) },
      space: {
        findUnique: vi.fn(async () => ({ organizationId: "organization-1" })),
        findFirst: vi.fn(async () => ({
          organizationId: "organization-1",
          organization: {
            allowPersonalPlugins: true,
            members: [{ id: "member-1" }],
            modelCredits: { mode: "credits", balanceMicros: 1_000_000n },
          },
        })),
      },
      member: { findUnique: vi.fn(async () => ({ role: "owner" })) },
      billingAccount: { findUnique: vi.fn(async () => null) },
      modelCreditAccount: {
        upsert: vi.fn(async () => ({ mode: "credits", balanceMicros: 1_000_000n })),
        findUnique: vi.fn(async () => ({ mode: "credits" })),
      },
      modelCreditLot: { findFirst: vi.fn(async () => null) },
      spacePolicy: { findUnique: async () => null },
      taughtSkill: { findMany: vi.fn(async () => []) },
      vaultCredential: { findMany: vi.fn(async () => []) },
      agentSkill: { findMany: vi.fn(async () => []) },
      $queryRaw: vi.fn(async () => []),
      externalEffect: { findMany: vi.fn(async () => []) },
      userActionApprovalRule: { findMany: vi.fn(async () => []) },
      userActionAutoReviewPreference: { findUnique: vi.fn(async () => null) },
      artifact: { findMany: vi.fn(async () => []) },
    },
    [
      {
        userId: USER_ID,
        role: "main",
        position: 0,
        thinkingLevel: null,
        ...(creditPrimary ? { ...BACKUP, creditOfferingId: "approved" } : primary),
      },
      {
        userId: USER_ID,
        role: "main",
        position: 1,
        thinkingLevel: null,
        ...BACKUP,
        ...(creditPrimary ? { credentialId: connection(BACKUP.provider, "secret-backup").id } : {}),
      },
    ],
  );
  // The run's lease runs in a transaction too.
  Object.assign(tx, {
    $queryRaw: vi.fn(async () => []),
    space: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
    run: prisma.run,
  });
  const finalizeRun = vi.fn(async () => ({ continuationRunId: null }));
  const executor = createRunExecutor(
    executorDeps({
      prisma,
      billingEnabled: creditPrimary,
      secretStore: {
        load: vi.fn(async (_ciphertext: string, secretId: string) => {
          if (disconnectAfterSelection && secretId === "secret-primary")
            state.secrets = state.secrets.filter((row) => row.id !== secretId);
          return secretId === "secret-primary" ? primarySecret : plaintexts[secretId];
        }),
        put: vi.fn(async () => ({ ciphertext: "sealed-marker" })),
        delete: vi.fn(async () => undefined),
      },
      runtime: fakeRuntime(runtimeRun),
      sandbox: {
        describe: () => ({ capabilities: { graphical: false } }),
        listFiles: vi.fn(async () => []),
        readFile: vi.fn().mockRejectedValue(new Error("missing")),
        exportWorkspace: vi.fn(async function* () {
          yield* [];
        }),
      },
      events: { append: vi.fn(async () => undefined), finalizeRun },
    }),
  );
  await executor.continueRun("run-1", "worker-1");
  return {
    request,
    run,
    runtimeRun,
    finalizeRun,
    operatorLookup: prisma.userModelCredential.findUnique,
  };
}

describe("a main model that cannot start runs on the member's backup", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("starts inference before the optional version write finishes", async () => {
    const { run, request } = await runTurn({ primaryConnected: false, delayVersion: true });
    expect(request).toBeDefined();
    expect(run).toMatchObject({ promptVersion: promptVersion() });
  });

  it("correlates setup and the initial model request on the same attempt", async () => {
    const original = getLogger();
    const sink = createTestSink();
    vi.stubEnv("GIT_SHA", "test-revision");
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      await runTurn({ primaryConnected: false });
      const identity = {
        "run.id": "run-1",
        "run.attempt_id": "attempt-1",
        "run.revision": "test-revision",
        "run.process_age_ms": expect.any(Number),
        "run.resumed": false,
      };
      expect(sink.events.find((e) => e.message === "run.assembly_timing")).toMatchObject(identity);
      expect(sink.events.find((e) => e.message === "run.response_timing")).toMatchObject({
        ...identity,
        "model.provider": BACKUP.provider,
        "model.id": BACKUP.modelId,
        "run.send_to_model_ms": expect.any(Number),
        "run.attempt_to_model_ms": expect.any(Number),
      });
      expect(
        sink.events.find((e) => e.message === "model.primary_unavailable.backup_used"),
      ).toMatchObject({
        runId: "run-1",
        "model.provider": BACKUP.provider,
        "model.id": BACKUP.modelId,
        reason: "no_primary_model",
      });
    } finally {
      installLogger(original);
    }
  });

  it("starts on the explicit personal backup when its credit primary's operator key is missing", async () => {
    const original = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      const { request, run, operatorLookup, finalizeRun } = await runTurn({
        primaryConnected: false,
        creditPrimary: true,
      });
      expect(operatorLookup).toHaveBeenCalledWith({ where: { id: "missing-operator-key" } });
      expect(request?.model).toMatchObject({
        provider: BACKUP.provider,
        id: BACKUP.modelId,
        apiKey: "fake-backup-key",
        connectionId: connection(BACKUP.provider, "secret-backup").id,
      });
      expect(request?.model.callObserver).toBeUndefined();
      expect(run).toMatchObject({ modelProvider: BACKUP.provider, modelId: BACKUP.modelId });
      expect(finalizeRun).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed" }));
      expect(
        sink.events.find((e) => e.message === "model.primary_unavailable.backup_used"),
      ).toMatchObject({
        runId: "run-1",
        "model.provider": BACKUP.provider,
        "model.id": BACKUP.modelId,
        "primary_model.provider": BACKUP.provider,
        "primary_model.id": BACKUP.modelId,
        reason: "credit_connection_unavailable",
      });
    } finally {
      installLogger(original);
    }
  });
  it("keeps secret-store outages retryable rather than treating them as broken model choices", () => {
    expect(isTerminalModelSetupError(new SecretStoreUnavailableError(503, "fake-outage"))).toBe(
      false,
    );
  });
  it.skipIf(process.platform !== "linux")(
    "fails the turn before starting another model for a missing personal CLI main",
    async () => {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      const { runtimeRun, finalizeRun } = await runTurn({
        primary: { provider: "antigravity-cli", modelId: "chosen" },
        primaryConnected: false,
      });
      expect(runtimeRun).not.toHaveBeenCalled();
      expect(finalizeRun).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: "failed",
          error: "Connect your CLI account before running this bot.",
        }),
      );
    },
  );

  it.skipIf(process.platform !== "linux")(
    "keeps a withdrawn pinned CLI model from starting a paid backup",
    async () => {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      const provider = "antigravity-cli";
      const { runtimeRun, finalizeRun } = await runTurn({
        primary: {
          provider,
          modelId: "removed",
          credentialId: connection(provider, "secret-primary").id,
        },
        primaryConnected: true,
        primarySecret: serializeModelSecret({
          kind: "cli",
          profileId: "fixture",
          enabledModelIds: [],
        }),
      });
      expect(runtimeRun).not.toHaveBeenCalled();
      expect(finalizeRun).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: "failed",
          error: "Choose a model offered by this local CLI connection.",
        }),
      );
    },
  );

  it.skipIf(process.platform !== "linux").each([
    {
      when: "before",
      pinnedMain: false,
      error: "Connect your CLI account before running this bot.",
    },
    { when: "after", pinnedMain: true, error: "Connect that model provider again." },
  ])(
    "stops an unpinned bot when its CLI login disappears $when the bot selects it",
    async ({ pinnedMain, error }) => {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      const provider = "antigravity-cli";
      // The first catalog read disconnects the login. Pinning only the account main
      // defers that read until the bot selects its own unpinned connection.
      const { runtimeRun, finalizeRun } = await runTurn({
        primary: {
          provider,
          modelId: "chosen",
          credentialId: pinnedMain ? connection(provider, "secret-primary").id : undefined,
        },
        primaryConnected: true,
        primarySecret: serializeModelSecret({
          kind: "cli",
          profileId: "fixture",
          enabledModelIds: ["chosen"],
        }),
        disconnectAfterSelection: true,
      });
      expect(runtimeRun).not.toHaveBeenCalled();
      expect(finalizeRun).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "failed", error }),
      );
    },
  );

  it("starts on the backup when the main model has no connection", async () => {
    const { request, run, finalizeRun } = await runTurn({ primaryConnected: false });

    expect(request?.model).toMatchObject({
      provider: BACKUP.provider,
      id: BACKUP.modelId,
      apiKey: "fake-backup-key",
    });
    expect(request?.fallbackModels).toEqual([]);
    expect(run).toMatchObject({
      modelProvider: BACKUP.provider,
      modelId: BACKUP.modelId,
      promptVersion: promptVersion(),
    });
    expect(finalizeRun).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed" }));
  });

  it("starts on the backup when the provider rejects the main model's sign-in", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "invalid_grant", error_description: "revoked" }), {
          status: 400,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { request, run, finalizeRun } = await runTurn({ primaryConnected: true });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(request?.model).toMatchObject({ provider: BACKUP.provider, id: BACKUP.modelId });
    expect(request?.model.oauth).toBeUndefined();
    expect(run).toMatchObject({ modelProvider: BACKUP.provider, modelId: BACKUP.modelId });
    expect(finalizeRun).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed" }));
  });

  it("fails as before when no backup can start either", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "invalid_grant", error_description: "revoked" }), {
            status: 400,
          }),
      ),
    );

    const { runtimeRun, finalizeRun } = await runTurn({
      primaryConnected: true,
      backupConnected: false,
    });

    expect(runtimeRun).not.toHaveBeenCalled();
    expect(finalizeRun).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failed", error: OAUTH_RECONNECT_REQUIRED_ERROR }),
    );
  });
});
