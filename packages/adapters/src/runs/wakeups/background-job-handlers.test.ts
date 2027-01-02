import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentHomeStore,
  AgentRuntime,
  ArtifactStore,
  BackgroundJob,
  JobPublisher,
  JobQueueOrder,
  JobTransaction,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { memoryRetainTurnJob, SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { currentDbContext } from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { ownerProfileDirectory } from "../../cli-models/owner-cli-profile.js";
import {
  finishOwnerCliCleanup,
  ownerCliAccountCleanupJob,
  ownerCliCleanupJob,
} from "../../cli-models/personal-cli-connections.js";
import type * as ComputerControl from "../../computers/screens/computer-control.js";
import { expireComputerControl } from "../../computers/screens/computer-control.js";
import {
  abandonRetainedConversation,
  retainRunConversation,
  settleRetainedConversation,
} from "../../memory/conversation-memory.js";
import { compactHistory } from "../../runtime/context/history-compaction.js";
import type { EncryptedSecretStore } from "../../secrets/secrets.js";
import { workspaceSaveTarget } from "../assembly/run-computer.js";
import { createRunExecutor } from "../executor/executor.js";
import { createBackgroundJobHandlers } from "./background-job-handlers.js";
import { InMemoryJobQueue } from "./in-memory-job-queue.js";

vi.mock("../../memory/conversation-memory.js", () => ({
  abandonRetainedConversation: vi.fn(async () => undefined),
  retainRunConversation: vi.fn(async () => ({})),
  settleRetainedConversation: vi.fn(async () => ({ settled: true })),
}));
vi.mock("../../runtime/context/history-compaction.js", () => ({
  compactHistory: vi.fn(async () => undefined),
}));
vi.mock("../../computers/screens/computer-control.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ComputerControl>()),
  expireComputerControl: vi.fn(async () => false),
}));

const owner = { spaceId: "space-1", userId: "user-1" };
const owned = () => ({ findUnique: vi.fn(async () => owner) });
const unpaused = () => ({ findUnique: vi.fn(async () => ({ pausedAt: null })) });
const missing = () => ({ findUnique: vi.fn(async () => null) });

it.skipIf(process.platform !== "linux")(
  "keeps current and legacy logins when cancelled cleanup jobs fire",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cli-backup-"));
    const queue = new InMemoryJobQueue();
    const provider = "test-cli";
    const userId = "test-owner";
    const profileId = "00000000-0000-4000-8000-000000000001";
    const saved = ownerProfileDirectory(root, provider, userId, profileId);
    const other = ownerProfileDirectory(root, provider, "other-owner", profileId);
    const backup = ownerCliCleanupJob(provider, userId, profileId);
    const credential = { userId, provider, secretId: `cli-profile-${profileId}` };
    const userModelCredential = {
      findMany: async ({ where }: { where: typeof credential }) =>
        where.userId === userId && where.provider === provider ? [credential] : [],
    };
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", root);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const id = "00000000-0000-4000-8000-000000000001";
      vi.stubEnv("RAKAZO_CLI_VOLUME_ID", id);
      await mkdir(join(root, ".rakazo-cli-volume", id), { recursive: true, mode: 0o700 });
      await mkdir(saved, { recursive: true });
      await mkdir(other, { recursive: true });
      const handlers = createBackgroundJobHandlers({
        prisma: {
          userModelCredential,
          secret: { findMany: async () => [{ id: "legacy", ciphertext: "fixture" }] },
        },
        secretStore: { load: async () => JSON.stringify({ kind: "cli", profileId }) },
      } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
      await queue.start(handlers);
      const tomorrow = new Date(Date.now() + 24 * 60 * 60_000);
      await queue.enqueue({ ...backup, availableAt: tomorrow });
      await queue.cancelIn({} as JobTransaction, backup.replaceKey);
      vi.setSystemTime(tomorrow);
      await queue.awaitIdle();
      expect(queue.failureCounts()).toEqual([]);
      await handlers["cli.profile.cleanup"]({ ...backup.payload, userId: "other-owner" });
      await expect(stat(other)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await stat(saved)).isDirectory()).toBe(true);
      // A rolled-back disconnect leaves the old catalog as the only profile locator.
      credential.secretId = "legacy";
      await handlers["cli.profile.cleanup"](backup.payload);
      expect((await stat(saved)).isDirectory()).toBe(true);
    } finally {
      await queue.close();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "keeps a retired profile queued while its volume is unavailable and removes it after recovery",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "cli-cleanup-"));
    const root = join(work, "profiles");
    const offline = join(work, "offline");
    const profile = {
      provider: "test-cli",
      userId: "test-owner",
      profileId: "00000000-0000-4000-8000-000000000002",
    };
    const retired = ownerProfileDirectory(
      root,
      profile.provider,
      profile.userId,
      profile.profileId,
    );
    const current = ownerProfileDirectory(root, profile.provider, profile.userId, "current");
    const user = { findUnique: vi.fn().mockResolvedValue(null) };
    const handlers = createBackgroundJobHandlers({
      prisma: { user, userModelCredential: { findMany: async () => [] } },
    } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
    const cleanup = handlers["cli.profile.cleanup"];
    const queue = new InMemoryJobQueue();
    vi.useFakeTimers({ toFake: ["Date"] });
    const account = { deletedUserId: profile.userId };
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", root);
    try {
      await mkdir(root, { mode: 0o700 });
      const id = "00000000-0000-4000-8000-000000000001";
      vi.stubEnv("RAKAZO_CLI_VOLUME_ID", id);
      await mkdir(join(root, ".rakazo-cli-volume", id), { recursive: true, mode: 0o700 });
      await mkdir(retired, { recursive: true });
      await mkdir(current, { recursive: true });
      await writeFile(join(retired, "login"), "fake login");
      user.findUnique.mockRejectedValueOnce(new Error("offline"));
      await expect(cleanup(account)).rejects.toMatchObject({ held: true });
      expect((await stat(current)).isDirectory()).toBe(true);
      await rename(root, offline);
      await queue.start(handlers);
      const job = ownerCliCleanupJob(profile.provider, profile.userId, profile.profileId);
      await queue.enqueue(job);
      await finishOwnerCliCleanup(queue, job);
      await queue.awaitIdle();
      await expect(cleanup(profile, undefined, { number: 25, max: 25 })).rejects.toMatchObject({
        held: true,
      });
      await expect(cleanup(account)).rejects.toMatchObject({ held: true });
      // The unmounted path can contain stale files. A cleanup must never mark it as trusted.
      await mkdir(root, { mode: 0o700 });
      await mkdir(retired, { recursive: true });
      await expect(cleanup(profile)).rejects.toMatchObject({ held: true });
      await expect(cleanup(account)).rejects.toMatchObject({ held: true });
      expect((await stat(retired)).isDirectory()).toBe(true);
      await rename(root, join(work, "stale"));
      // A second initialized volume cannot acknowledge either deletion.
      await mkdir(root, { mode: 0o700 });
      await mkdir(join(root, ".rakazo-cli-volume", "00000000-0000-4000-8000-000000000002"), {
        recursive: true,
        mode: 0o700,
      });
      await expect(cleanup(profile)).rejects.toMatchObject({ held: true });
      await expect(cleanup(account)).rejects.toMatchObject({ held: true });
      await rename(root, join(work, "replacement"));
      await rename(offline, root);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await queue.awaitIdle();
      await expect(stat(retired)).rejects.toMatchObject({ code: "ENOENT" });
      expect(queue.failureCounts()).toEqual([]);
      expect(queue.keyedJob(job.replaceKey)).toBeUndefined();
      // A retry after removal but before job acknowledgement is idempotent.
      await expect(cleanup(profile)).resolves.toBeUndefined();
      user.findUnique.mockResolvedValue({ id: profile.userId });
      await expect(cleanup(account)).rejects.toMatchObject({ held: false });
      expect((await stat(current)).isDirectory()).toBe(true);
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", undefined);
      const deletion = ownerCliAccountCleanupJob(profile.userId);
      await queue.enqueue(deletion);
      vi.setSystemTime(deletion.availableAt);
      await queue.awaitIdle();
      expect(queue.failureCounts()).toEqual([]);
      expect(queue.keyedJob(deletion.replaceKey)?.attempts).toBe(1);
      expect((await stat(current)).isDirectory()).toBe(true);
      user.findUnique.mockResolvedValue(null);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await queue.awaitIdle();
      expect(queue.keyedJob(deletion.replaceKey)?.attempts).toBe(1);
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", root);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await queue.awaitIdle();
      expect(queue.keyedJob(deletion.replaceKey)).toBeUndefined();
      await expect(stat(current)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(cleanup(account)).resolves.toBeUndefined();
    } finally {
      await queue.close();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await rm(work, { recursive: true, force: true });
    }
  },
);

it("runs post-clear memory purge as its captured tenant after source rows are deleted", async () => {
  const purgeHistory = vi.fn(async () => {
    expect(currentDbContext()).toEqual({ kind: "tenant", ...owner });
    return { ok: true };
  });
  const handlers = createBackgroundJobHandlers({
    memoryProviders: {
      resolve: vi.fn(async () => ({
        provider: { connectionIdentity: "connection-1", purgeHistory },
      })),
    },
  } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
  await handlers["memory.purge-history"]({
    ...owner,
    botId: "bot-1",
    threadId: "deleted-thread",
    generations: [2, 3],
    connectionIdentity: "connection-1",
  });
  expect(purgeHistory).toHaveBeenCalledOnce();
});

describe("createBackgroundJobHandlers", () => {
  function chatHandlers() {
    const order: string[] = [];
    const continueRun = vi.fn(async () => {
      order.push("continue");
    });
    const publishSpaceChange = vi.fn(async (_spaceId: string, kind: string) => {
      order.push(`signal:${kind}`);
    });
    const delivery = {
      deliverRun: vi.fn(async (runId: string, _options?: { progress?: boolean }) => {
        order.push(`deliver:${runId}`);
      }),
      sendJob: vi.fn(async () => undefined),
      drainAll: vi.fn(async () => {
        order.push("drain");
      }),
      reportFailure: vi.fn(),
    };
    const teamChat = {
      engageJob: vi.fn(async () => undefined),
      ambientJob: vi.fn(async () => undefined),
    };
    const handlers = createBackgroundJobHandlers({
      executor: { continueRun },
      prisma: {
        run: owned(),
        space: unpaused(),
        messagingOutbound: missing(),
        externalMessage: missing(),
        externalConversation: missing(),
      },
      events: { publishSpaceChange },
      workerId: "worker-1",
      messagingDelivery: delivery,
      teamChat,
    } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
    return { handlers, delivery, teamChat, order, continueRun, publishSpaceChange };
  }

  it("sends what a run said once its turn ends, without failing the run when sending fails", async () => {
    const { handlers, delivery, order } = chatHandlers();
    await handlers["run.continue"]({ runId: "run-1" });
    expect(order).toEqual(["continue", "signal:runs", "deliver:run-1"]);

    const failure = new Error("chat app unavailable");
    delivery.deliverRun.mockRejectedValueOnce(failure);
    await expect(handlers["run.continue"]({ runId: "run-2" })).resolves.toBeUndefined();
    expect(delivery.reportFailure).toHaveBeenCalledExactlyOnceWith(
      "messaging reply delivery error",
      failure,
    );
  });

  it("signals the run's Space even when its turn throws", async () => {
    const { handlers, continueRun, publishSpaceChange } = chatHandlers();
    continueRun.mockRejectedValueOnce(new Error("setup failed"));
    await expect(handlers["run.continue"]({ runId: "run-1" })).rejects.toThrow("setup failed");
    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(owner.spaceId, "runs");
  });

  it("sends a recorded chat message from its backup job with the job's attempt", async () => {
    const { handlers, delivery } = chatHandlers();
    await handlers["messaging.send"]({ outboundId: "outbound-1" }, undefined, {
      number: 2,
      max: 5,
    });
    expect(delivery.sendJob).toHaveBeenCalledExactlyOnceWith("outbound-1", { number: 2, max: 5 });
  });

  it("sends an ended run's reply from its backup job", async () => {
    const { handlers, delivery } = chatHandlers();
    await handlers["messaging.reply"]({ runId: "run-1" });
    expect(delivery.deliverRun).toHaveBeenCalledExactlyOnceWith("run-1");
  });

  it("drains the previous release's delivery jobs through the new path", async () => {
    const { handlers, delivery, order } = chatHandlers();
    await handlers["messaging.deliver"]({ runId: "run-1" });
    await handlers["messaging.deliver"]({});
    expect(order).toEqual(["deliver:run-1", "drain", "drain"]);

    await handlers["messaging.progress"]({ runId: "run-2" });
    expect(delivery.deliverRun).toHaveBeenLastCalledWith("run-2", { progress: true });
  });

  it("hands team-chat engagement and ambient decisions to team chat", async () => {
    const { handlers, teamChat } = chatHandlers();
    await handlers["team_chat.engage"]({ externalMessageId: "external-1" });
    await handlers["team_chat.ambient"]({ conversationId: "conversation-1" });
    expect(teamChat.engageJob).toHaveBeenCalledExactlyOnceWith("external-1");
    expect(teamChat.ambientJob).toHaveBeenCalledExactlyOnceWith("conversation-1");
  });

  it("compacts the requested thread with the runtime, job publisher, and model key it was given", async () => {
    const prisma = { thread: owned(), space: unpaused() } as unknown as PrismaClient;
    const runtime = {} as unknown as AgentRuntime;
    const jobs = {} as unknown as JobPublisher & JobQueueOrder;
    const secretStore = {} as unknown as EncryptedSecretStore;
    const memoryProviders = { resolve: vi.fn(async () => null) };
    const resolveModel = vi.fn();
    const handlers = createBackgroundJobHandlers({
      executor: { resolveModel, contextStrategy: "current" } as unknown as ReturnType<
        typeof createRunExecutor
      >,
      prisma,
      sandbox: {} as unknown as SandboxProvider,
      home: {} as unknown as AgentHomeStore,
      artifacts: {} as unknown as ArtifactStore,
      jobs,
      events: {} as unknown as ThreadEvents,
      workerId: "worker-1",
      runtime,
      secretStore,
      memoryProviders,
      deploymentModelKey: "openrouter-key",
      deploymentModelConfigured: true,
    });

    await handlers["history.compact"]({
      threadId: "thread-1",
      userId: "user-1",
      sourceRunId: "source",
    });

    expect(compactHistory).toHaveBeenCalledWith(
      {
        prisma,
        runtime,
        jobs,
        memoryProviders,
        deploymentModelKey: "openrouter-key",
        deploymentModelConfigured: true,
        resolveModel,
      },
      "thread-1",
      "user-1",
      "source",
    );
  });

  it.each([undefined, "retrieval", "snapshots", "cache-aware"] as const)(
    "does not spend on a queued legacy compaction after switching to %s",
    async (contextStrategy) => {
      vi.mocked(compactHistory).mockClear();
      const runtime = { run: vi.fn() } as unknown as AgentRuntime;
      const handlers = createBackgroundJobHandlers({
        executor:
          contextStrategy === undefined
            ? createRunExecutor({ prisma: {} as PrismaClient } as Parameters<
                typeof createRunExecutor
              >[0])
            : ({ contextStrategy } as ReturnType<typeof createRunExecutor>),
        prisma: { thread: owned(), space: unpaused() } as unknown as PrismaClient,
        sandbox: {} as unknown as SandboxProvider,
        home: {} as unknown as AgentHomeStore,
        artifacts: {} as unknown as ArtifactStore,
        jobs: {} as unknown as JobPublisher & JobQueueOrder,
        events: {} as unknown as ThreadEvents,
        workerId: "worker-fixture",
        runtime,
        secretStore: {} as unknown as EncryptedSecretStore,
        memoryProviders: { resolve: vi.fn(async () => null) },
      });

      await handlers["history.compact"]({ threadId: "thread-fixture" });

      expect(compactHistory).not.toHaveBeenCalled();
      expect(runtime.run).not.toHaveBeenCalled();
    },
  );

  it("runs a job as the tenant of the row it acts for, and skips one whose row is gone", async () => {
    const seen: unknown[] = [];
    const continueRun = vi.fn(async () => {
      seen.push(currentDbContext());
    });
    const lookups = { findUnique: vi.fn(async () => owner) };
    const handlers = createBackgroundJobHandlers({
      executor: { continueRun } as unknown as ReturnType<typeof createRunExecutor>,
      prisma: { run: lookups } as unknown as PrismaClient,
      sandbox: {} as unknown as SandboxProvider,
      home: {} as unknown as AgentHomeStore,
      artifacts: {} as unknown as ArtifactStore,
      jobs: {} as unknown as JobPublisher & JobQueueOrder,
      events: {} as unknown as ThreadEvents,
      workerId: "worker-1",
      runtime: {} as unknown as AgentRuntime,
      secretStore: {} as unknown as EncryptedSecretStore,
      memoryProviders: { resolve: vi.fn(async () => null) },
    });

    await handlers["run.continue"]({ runId: "run-1" });
    expect(seen).toEqual([{ kind: "tenant", ...owner }]);
    expect(lookups.findUnique).toHaveBeenCalledWith({
      where: { id: "run-1" },
      select: { spaceId: true, userId: true },
    });

    const onRunStarted = vi.fn();
    await handlers["run.continue"]({ runId: "run-1" }, { onRunStarted });
    expect(continueRun).toHaveBeenLastCalledWith("run-1", "worker-1", onRunStarted);

    lookups.findUnique.mockResolvedValueOnce(null as never);
    await handlers["run.continue"]({ runId: "run-gone" });
    expect(continueRun).toHaveBeenCalledTimes(2);
  });

  it("holds a paused Space's jobs without running them, but still stops its runs", async () => {
    const wakeRoutine = vi.fn(async () => undefined);
    const continueRun = vi.fn(async () => undefined);
    const sendJob = vi.fn(async () => undefined);
    const handlers = createBackgroundJobHandlers({
      executor: { wakeRoutine, continueRun } as unknown as ReturnType<typeof createRunExecutor>,
      prisma: {
        computer: {
          findUnique: vi.fn(async () => ({
            spaceId: "space-1",
            userId: "user-1",
            providerRef: null,
            state: "stopped",
          })),
        },
        routine: owned(),
        run: owned(),
        thread: owned(),
        messagingOutbound: {
          findUnique: vi.fn(async () => ({ threadId: "thread-1", identityId: null })),
        },
        space: { findUnique: vi.fn(async () => ({ pausedAt: new Date() })) },
      } as unknown as PrismaClient,
      events: { publishSpaceChange: vi.fn(async () => undefined) } as unknown as ThreadEvents,
      workerId: "worker-1",
      messagingDelivery: { sendJob, deliverRun: vi.fn(async () => undefined) },
    } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);

    const held = expect.objectContaining({ name: "RetryJobLaterError", held: true });
    await handlers["routine.wakeup"]({ routineId: "routine-1", scheduledFor: "2026-12-02T09:00Z" });
    await expect(handlers["messaging.send"]({ outboundId: "outbound-1" })).rejects.toEqual(held);
    expect(wakeRoutine).not.toHaveBeenCalled();
    expect(sendJob).not.toHaveBeenCalled();

    // The executor cancels a run of a paused Space rather than leaving it queued.
    await handlers["run.continue"]({ runId: "run-1" });
    expect(continueRun).toHaveBeenCalledExactlyOnceWith("run-1", "worker-1");

    // Idle sleep still runs for a paused Space so its VM does not stay billed indefinitely.
    await expect(handlers["computer.sleep"]({ computerId: "computer-1" })).resolves.toBeUndefined();
  });

  it("only claims the original running guest for a reply backup retry", async () => {
    const row = {
      ...owner,
      id: "computer-1",
      homeKey: "home",
      scope: "dedicated",
      kind: "e2b",
      state: "running",
      providerRef: "replacement",
    };
    const updateMany = vi.fn(async () => ({ count: 0 }));
    const handlers = createBackgroundJobHandlers({
      home: {},
      prisma: { computer: { findUnique: async () => row, updateMany } },
    } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
    const payload = {
      computerId: row.id,
      target: workspaceSaveTarget(row.id, {
        id: "original",
        botId: row.homeKey,
        kind: row.kind,
        providerRef: "original",
      }),
    };
    await handlers["computer.checkpoint"](payload);
    row.providerRef = "original";
    row.state = "stopped";
    await handlers["computer.checkpoint"](payload);
    expect(updateMany).not.toHaveBeenCalled();
    row.state = "running";
    await handlers["computer.checkpoint"](payload);
    expect(updateMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: expect.objectContaining({
          providerRef: "original",
          state: "running",
          executionLeases: expect.anything(),
        }),
      }),
    );
  });

  it("tries a control release again later when the computer provider is unreachable", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
    vi.mocked(expireComputerControl).mockRejectedValueOnce(
      new SandboxUnresponsiveError("Boat could not be reached"),
    );
    const enqueue = vi.fn(async () => undefined);
    const handlers = createBackgroundJobHandlers({
      executor: {} as unknown as ReturnType<typeof createRunExecutor>,
      prisma: {
        computer: owned(),
        taughtSkill: { findFirst: vi.fn(async () => null) },
      } as unknown as PrismaClient,
      sandbox: {} as unknown as SandboxProvider,
      home: {} as unknown as AgentHomeStore,
      artifacts: {} as unknown as ArtifactStore,
      jobs: { enqueue } as unknown as JobPublisher & JobQueueOrder,
      events: {} as unknown as ThreadEvents,
      workerId: "worker-1",
      runtime: {} as unknown as AgentRuntime,
      secretStore: {} as unknown as EncryptedSecretStore,
      memoryProviders: { resolve: vi.fn(async () => null) },
    });

    await handlers["computer.control-expire"]({ computerId: "computer-1", leaseId: "lease-1" });

    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "computer.control-expire",
        payload: { computerId: "computer-1", leaseId: "lease-1" },
      }),
    );
    expect(sink.events.map((event) => [event.level, event.message])).toEqual([
      ["warn", "computer.control_expire_deferred"],
    ]);
  });

  it("resolves the deployment model when no user credential is configured", async () => {
    const prisma = {
      userModelPreference: { findFirst: vi.fn(async () => null) },
      spaceMember: { findUnique: vi.fn(async () => null) },
      spaceSettingOverride: { findUnique: vi.fn(async () => null) },
      userModelRoleChoice: { findMany: vi.fn(async () => []) },
      userModelCredential: { findFirst: vi.fn(async () => null) },
      spacePolicy: { findUnique: async () => null },
      deploymentSettings: { findUnique: vi.fn(async () => null) },
    } as unknown as PrismaClient;
    const executor = createRunExecutor({
      prisma,
      deploymentModelKey: "deployment-key",
      deploymentModelConfigured: true,
    } as Parameters<typeof createRunExecutor>[0]);

    await expect(
      executor.resolveModel({ userId: "user-1", spaceId: "workspace-1" }),
    ).resolves.toEqual({
      provider: "openrouter",
      id: "anthropic/claude-haiku-5.5",
      apiKey: "deployment-key",
      baseUrl: undefined,
      thinkingLevel: null,
      oauth: undefined,
      billing: "deployment",
    });
  });

  it("preserves a configured local model when resolving background compaction", async () => {
    const prisma = {
      userModelPreference: { findFirst: vi.fn(async () => null) },
      spaceMember: { findUnique: vi.fn(async () => null) },
      spaceSettingOverride: { findUnique: vi.fn(async () => null) },
      userModelRoleChoice: { findMany: vi.fn(async () => []) },
      userModelCredential: { findFirst: vi.fn(async () => null) },
      spacePolicy: { findUnique: async () => null },
      deploymentSettings: {
        findUnique: vi.fn(async () => ({
          defaultModelProvider: "local",
          defaultModelId: "qwen3:4b",
        })),
      },
    } as unknown as PrismaClient;
    const executor = createRunExecutor({
      prisma,
    } as Parameters<typeof createRunExecutor>[0]);

    await expect(
      executor.resolveModel({ userId: "user-1", spaceId: "workspace-1" }),
    ).resolves.toEqual({
      provider: "local",
      id: "qwen3:4b",
      apiKey: undefined,
      baseUrl: undefined,
      thinkingLevel: null,
      oauth: undefined,
      billing: "deployment",
    });
  });
});

it("retries a secret cleanup without deleting a reference that is in use again", async () => {
  const remove = vi.fn(async () => undefined);
  const findUnique = vi.fn(async () => ({ ciphertext: "active-ref" }));
  const handlers = createBackgroundJobHandlers({
    prisma: { messagingInstallation: { findUnique }, secret: { findUnique } },
    secretStore: { delete: remove },
  } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
  const cleanup = { kind: "secret_row", recordId: "secret-a" } as const;
  await handlers["secret.cleanup"]({ ...cleanup, ref: "active-ref" });
  expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "secret-a" } }));
  expect(remove).not.toHaveBeenCalled();
  await handlers["secret.cleanup"]({ ...cleanup, ref: "retired-ref" });
  expect(remove).toHaveBeenCalledWith(
    "retired-ref",
    expect.objectContaining({ recordId: "secret-a" }),
  );
  remove.mockRejectedValueOnce(new Error("secret store temporarily unavailable") as never);
  await expect(handlers["secret.cleanup"]({ ...cleanup, ref: "retired-ref" })).rejects.toThrow(
    "temporarily unavailable",
  );
});

it("drains the previous release's messaging credential cleanup jobs the same way", async () => {
  const remove = vi.fn(async () => undefined);
  const findUnique = vi.fn(async () => ({ ciphertext: "active-ref" }));
  const handlers = createBackgroundJobHandlers({
    prisma: { messagingInstallation: { findUnique } },
    secretStore: { delete: remove },
  } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
  await handlers["messaging.credential-cleanup"]({
    installationId: "install-a",
    ref: "active-ref",
  });
  expect(remove).not.toHaveBeenCalled();
  await handlers["messaging.credential-cleanup"]({
    installationId: "install-a",
    ref: "retired-ref",
  });
  expect(findUnique).toHaveBeenLastCalledWith(
    expect.objectContaining({ where: { id: "install-a" } }),
  );
  expect(remove).toHaveBeenCalledWith(
    "retired-ref",
    expect.objectContaining({ recordId: "install-a" }),
  );
});

describe("memory.retain-turn", () => {
  const identity = {
    connectionIdentity: "connection-1",
    source: { ...owner, botId: "bot-1", threadId: "thread-1" },
  };
  const retainTurn = (runExists = true) => {
    const jobs = {
      enqueue: vi.fn(async (_job: BackgroundJob) => undefined),
      cancel: vi.fn(async (_key: string) => undefined),
    };
    const run = { findUnique: vi.fn(async () => (runExists ? owner : null)) };
    const handlers = createBackgroundJobHandlers({
      executor: {} as unknown as ReturnType<typeof createRunExecutor>,
      prisma: { run, space: unpaused() } as unknown as PrismaClient,
      sandbox: {} as unknown as SandboxProvider,
      home: {} as unknown as AgentHomeStore,
      artifacts: {} as unknown as ArtifactStore,
      jobs: jobs as unknown as JobPublisher & JobQueueOrder,
      events: {} as unknown as ThreadEvents,
      workerId: "worker-1",
      runtime: {} as unknown as AgentRuntime,
      secretStore: {} as unknown as EncryptedSecretStore,
      memoryProviders: { resolve: vi.fn(async () => null) },
    });
    return { jobs, run, handle: handlers["memory.retain-turn"] };
  };

  it("uses the captured source tenant when group deletion removed the run", async () => {
    const { handle, run } = retainTurn(false);
    const seen: unknown[] = [];
    vi.mocked(settleRetainedConversation).mockImplementationOnce(async () => {
      seen.push(currentDbContext());
      return { settled: true };
    });
    await handle({
      runId: "run-1",
      pending: {
        ...identity,
        token: "op-1",
        generation: 3,
        checks: 1,
        source: { ...owner, botId: "bot-1", threadId: "thread-1" },
      },
    });
    expect(run.findUnique).not.toHaveBeenCalled();
    expect(seen).toEqual([{ kind: "tenant", ...owner }]);
  });

  it("checks again later when the provider is still storing a new turn", async () => {
    vi.mocked(retainRunConversation).mockResolvedValueOnce({
      pending: { ...identity, token: "op-1", generation: 3 },
    });
    const { jobs, handle } = retainTurn();
    const before = Date.now();
    await handle({ runId: "run-1", messageIds: ["m-1"] });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "memory.retain-turn",
        payload: {
          runId: "run-1",
          messageIds: ["m-1"],
          pending: { ...identity, token: "op-1", generation: 3, checks: 0 },
        },
        replaceKey: "memory.retain-turn:run-1:settle",
      }),
    );
    const [job] = jobs.enqueue.mock.calls[0] as unknown as [{ availableAt: Date }];
    expect(job.availableAt.getTime()).toBeGreaterThanOrEqual(before + 5_000);
  });

  it("polls a pending turn without resubmitting it", async () => {
    vi.mocked(retainRunConversation).mockClear();
    vi.mocked(settleRetainedConversation).mockResolvedValueOnce({ settled: false });
    const { jobs, handle } = retainTurn();
    const pending = { ...identity, token: "op-1", generation: 3, checks: 2 };
    await handle({ runId: "run-1", pending });
    expect(retainRunConversation).not.toHaveBeenCalled();
    expect(settleRetainedConversation).toHaveBeenCalledWith(expect.anything(), "run-1", pending);
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ payload: { runId: "run-1", pending: { ...pending, checks: 3 } } }),
    );
  });

  it("keeps the confirmed token when a canceled slow recovery requeues itself", async () => {
    const { jobs, handle } = retainTurn();
    const durable = new Map<string, BackgroundJob>();
    jobs.enqueue.mockImplementation(async (job) => {
      durable.set(job.replaceKey!, job);
    });
    jobs.cancel.mockImplementation(async (key) => {
      durable.delete(key);
    });
    const pending = { ...identity, generation: 3, checks: 0, unconfirmed: true as const };
    const recovery = memoryRetainTurnJob("run-1", [], { pending });
    durable.set(recovery.replaceKey!, recovery);
    const started = deferred();
    const slow = deferred<{ settled: boolean }>();
    vi.mocked(settleRetainedConversation).mockImplementationOnce(async () => {
      started.resolve();
      return slow.promise;
    });
    const running = handle({ runId: "run-1", pending });
    await started.promise;
    vi.mocked(retainRunConversation).mockResolvedValueOnce({
      pending: { ...identity, generation: 3, token: "op-1" },
    });
    await handle({ runId: "run-1" });
    expect(jobs.cancel).toHaveBeenCalledWith(recovery.replaceKey);
    expect(durable.has(recovery.replaceKey!)).toBe(false);
    slow.resolve({ settled: false });
    await running;
    expect(durable.get("memory.retain-turn:run-1:settle")).toMatchObject({
      payload: { pending: { token: "op-1" } },
    });
    expect(durable.get(recovery.replaceKey!)).toMatchObject({
      payload: { pending: { unconfirmed: true, checks: 1 } },
    });
  });

  it("preserves recovery when the confirmed handoff cannot be queued", async () => {
    const { jobs, handle } = retainTurn();
    vi.mocked(retainRunConversation).mockResolvedValueOnce({
      pending: { ...identity, generation: 3, token: "op-1" },
    });
    jobs.enqueue.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(handle({ runId: "run-1" })).rejects.toThrow("queue unavailable");
    expect(jobs.cancel).not.toHaveBeenCalled();
  });

  it("bounds a recovery that resumed after cancellation", async () => {
    const { jobs, handle } = retainTurn();
    const pending = { ...identity, generation: 3, checks: 149, unconfirmed: true as const };
    vi.mocked(settleRetainedConversation).mockResolvedValueOnce({ settled: false });
    await handle({ runId: "run-1", pending });
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(abandonRetainedConversation).toHaveBeenCalledWith(expect.anything(), "run-1", {
      ...pending,
      checks: 150,
    });
  });

  it("keeps failed post-clear cleanup on the bounded polling backoff", async () => {
    vi.mocked(settleRetainedConversation).mockRejectedValueOnce(new Error("purge unavailable"));
    const { jobs, handle } = retainTurn();
    const pending = { ...identity, token: "op-1", generation: 3, checks: 6 };
    await expect(handle({ runId: "run-1", pending })).resolves.toBeUndefined();
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: { runId: "run-1", pending: { ...pending, checks: 7 } },
      }),
    );
  });

  it.each([
    ["a new turn is stored at once", {}],
    [
      "a pending turn settles",
      { pending: { ...identity, token: "op-1", generation: 3, checks: 4 } },
    ],
  ])("stops once %s", async (_case, extra) => {
    const { jobs, handle } = retainTurn();
    await handle({ runId: "run-1", ...extra });
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    [2, 40_000],
    [5, 320_000],
    [6, 600_000],
    [120, 600_000],
  ])(
    "waits longer after each check, at most 10 minutes (after %i checks)",
    async (checks, delay) => {
      vi.mocked(settleRetainedConversation).mockResolvedValueOnce({ settled: false });
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        const { jobs, handle } = retainTurn();
        await handle({
          runId: "run-1",
          pending: { ...identity, token: "op-1", generation: 3, checks },
        });
        const [job] = jobs.enqueue.mock.calls[0] as unknown as [{ availableAt: Date }];
        expect(job.availableAt.getTime()).toBe(1_000_000 + delay);
      } finally {
        now.mockRestore();
      }
    },
  );

  it("gives up after about a day of checks, purging the turn if its chat was cleared", async () => {
    vi.mocked(settleRetainedConversation).mockResolvedValueOnce({ settled: false });
    const { jobs, handle } = retainTurn();
    await expect(
      handle({
        runId: "run-1",
        pending: { ...identity, token: "op-1", generation: 3, checks: 149 },
      }),
    ).resolves.toBeUndefined();
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(abandonRetainedConversation).toHaveBeenCalledWith(
      expect.anything(),
      "run-1",
      expect.objectContaining({ generation: 3 }),
    );
  });
});

describe("lifecycle email job", () => {
  const job = {
    kind: "model-credit",
    organizationId: "org-1",
    userId: "user-1",
    message: { subject: "Subject", text: "Text" },
  } as const;
  const handlers = (lifecycleEmail?: (payload: typeof job) => Promise<void>) =>
    createBackgroundJobHandlers({ lifecycleEmail } as unknown as Parameters<
      typeof createBackgroundJobHandlers
    >[0]);

  it("is dropped where account mail is not configured", async () => {
    await expect(handlers()["email.lifecycle"](job)).resolves.toBeUndefined();
  });

  it("hands the job to the sender outside any Space", async () => {
    const sent = vi.fn(async (_payload: typeof job) => {
      expect(currentDbContext()).toMatchObject({ kind: "system" });
    });
    await handlers(sent)["email.lifecycle"](job);
    expect(sent).toHaveBeenCalledWith(job);
  });
});
