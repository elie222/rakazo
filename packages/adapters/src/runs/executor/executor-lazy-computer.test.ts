import type { AgentRunRequest, ComputerRef } from "@rakazo/adapter-kit";
import {
  SandboxDamagedError,
  SandboxProviderAccountError,
  SandboxRateLimitError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { COMPUTER_DAMAGED_ERROR, COMPUTER_START_FAILED_ERROR } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as computerLifecycle from "../../computers/computer-lifecycle.js";
import { NoneSandboxProvider } from "../../providers/computer/none/none-sandbox.js";
import { VaultKeyUnavailableError } from "../../secrets/bot-secrets.js";
import * as runMessages from "../assembly/run-messages.js";
import { COMPUTER_TOOL_NAMES } from "../tools/run-tool-selection.js";
import { createRunExecutor } from "./executor.js";
import { executorDeps, fakePrisma, fakeRuntime } from "./executor.test-support.js";

const sink = createTestSink();

const provisionComputer = vi.hoisted(() => vi.fn());

vi.mock("../../computers/computer-lifecycle.js", async (importOriginal) =>
  (await import("./executor.test-support.js")).fakeComputerLifecycle(importOriginal, {
    fenced: ["run"],
    provisionComputer,
  }),
);

const COMPUTER: ComputerRef = {
  id: "sandbox-1",
  botId: "home-1",
  kind: "e2b",
  providerRef: "sandbox-1",
};

const COMPUTER_ROW = {
  state: "running",
  providerRef: COMPUTER.providerRef as string | null,
  kind: COMPUTER.kind,
  homeKey: COMPUTER.botId,
  controlHolder: "none",
  controlLeaseId: null as string | null,
  controlLeaseExpiresAt: null as Date | null,
};

const HELD_FOR_TAKEOVER_MINUTES = 24 * 60;
const minutesUntil = (date: Date) => Math.round((date.getTime() - Date.now()) / 60_000);

/** A routine run whose model makes the given tool calls, then answers. */
async function runRoutine(
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>,
  options: {
    trigger?: "user" | "routine";
    takeover?: boolean;
    takeoverReleased?: boolean;
    scope?: "dedicated" | "team";
    native?: boolean;
    nativeUnavailable?: boolean;
    noSandbox?: boolean;
    toolFailure?: "abort" | "recover";
    attachments?: "file" | "image";
    steering?: boolean;
    steeringAfterFirst?: boolean;
    copyFailureOnce?: boolean;
    onCopy?: () => void;
    parallel?: boolean;
    priorSetupFailures?: number;
    exportError?: Error;
    onExport?: () => Promise<void>;
    onReply?: () => void;
    setupError?: Error;
    shutdownSignal?: AbortSignal;
    checkpointShutdownSignal?: AbortSignal;
    /** User stop already flipped the run to cancelled before the turn ends. */
    cancelRun?: boolean;
    replacedAfterTools?: boolean;
    onRunStarted?: () => void;
    /** Awaited before each write to the computer's lease lands. */
    onLeaseWrite?: (expiresAt: Date) => Promise<void> | void;
  } = {},
) {
  const attachment: Extract<MessageBlock, { kind: "file" | "image" }> = {
    kind: options.attachments ?? "file",
    artifactId: "artifact-1",
    name: "private-upload.png",
    mimeType: options.attachments === "image" ? "image/png" : "text/plain",
    size: 4,
  };
  const run = {
    id: "run-1",
    botId: "bot-1",
    threadId: "thread-1",
    taskId: "task-1",
    spaceId: "space-1",
    userId: "user-1",
    status: "queued" as string,
    trigger: options.trigger ?? (options.attachments && !options.steering ? "user" : "routine"),
    sourceMessageId: options.attachments && !options.steering ? "message-1" : null,
    routineId: "routine-1",
    retryOfRunId: null,
    leaseOwner: null as string | null,
    leaseFence: 0,
    leaseExpiresAt: null as Date | null,
    wakeAt: null as Date | null,
    checkpoint: null as string | null,
  };
  const computerLease = { runId: run.id, fence: 7, expiresAt: new Date(Date.now() + 5 * 60_000) };
  const toolResults: unknown[] = [];
  const steeringInputs: unknown[] = [];
  // A test-owned signal cannot be aborted mid-run, so the runtime fake trips this
  // relay; the executor still sees the option's signal through AbortSignal.any.
  const shutdownRelay = new AbortController();
  const runtimeRun = vi.fn(async function* (request: AgentRunRequest) {
    if (options.cancelRun) run.status = "cancelled";
    if (options.steering && !options.steeringAfterFirst) {
      steeringInputs.push(...((await request.claimSteering?.([])) ?? []));
    }
    const execute = async (call: (typeof toolCalls)[number], index: number) => {
      try {
        toolResults.push(await request.executeTool?.(call.name, call.args, `exec-${index}`));
      } catch (error) {
        if (!options.toolFailure) throw error;
      }
      if (index === 0 && options.steeringAfterFirst) {
        steeringInputs.push(...((await request.claimSteering?.([])) ?? []));
      }
      if (options.toolFailure === "abort") {
        // Shutdown lands while the tool call is in flight, so the runtime aborts.
        shutdownRelay.abort();
        throw new DOMException("Aborted", "AbortError");
      }
    };
    if (options.parallel) await Promise.all(toolCalls.map(execute));
    else for (const [index, call] of toolCalls.entries()) await execute(call, index);
    if (options.replacedAfterTools) {
      run.leaseFence++;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    // Shutdown lands mid-turn, yet the stream still ends without an exception.
    shutdownRelay.abort();
    if (options.takeover) {
      yield { type: "takeover" as const, reason: "Sign in to the inbox." };
      return;
    }
    yield { type: "text-delta" as const, text: "Inbox is clear." };
    yield { type: "done" as const, text: "Inbox is clear." };
  });
  const prisma = {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
    $queryRaw: vi.fn(async () => []),
    space: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
    spaceMember: { findUnique: vi.fn(async () => ({ id: "member-1" })) },
    run: {
      findUnique: vi.fn(async () => run),
      findUniqueOrThrow: vi.fn(async (args?: { select?: { prompt?: boolean } }) =>
        args?.select?.prompt ? { id: run.taskId, prompt: "Sweep the inbox" } : run,
      ),
      // No other run of this bot waits for the computer.
      findFirst: vi.fn(async (args?: { where?: { status?: unknown; OR?: unknown } }) =>
        args?.where?.status === "queued" || Array.isArray(args?.where?.OR)
          ? null
          : { bot: { notifyOnFinish: false }, thread: { groupId: null } },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where?: { status?: unknown; leaseOwner?: unknown; leaseFence?: unknown };
          data: Record<string, unknown>;
        }) => {
          // Honor the lease fence the executor uses to avoid releasing a run it no longer owns.
          if (typeof where?.status === "string" && where.status !== run.status) return { count: 0 };
          if (typeof where?.leaseOwner === "string" && where.leaseOwner !== run.leaseOwner)
            return { count: 0 };
          if (typeof where?.leaseFence === "number" && where.leaseFence !== run.leaseFence)
            return { count: 0 };
          Object.assign(run, data);
          return { count: 1 };
        },
      ),
    },
    routine: { findUnique: vi.fn(async () => ({ notify: false, nextRunAt: null })) },
    event: { count: vi.fn(async () => 0) },
    bot: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.botId,
        name: "Assistant",
        title: "Assistant",
        description: "Test assistant",
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
        computerId: "computer-1",
        computerSwitching: false,
        memoryScope: null,
        computer: {
          id: "computer-1",
          scope: options.scope ?? "dedicated",
          kind: options.native ? "desktop" : "e2b",
          homeKey: "home-1",
        },
      })),
      findUnique: vi.fn(async () => ({ name: "Assistant" })),
      findMany: vi.fn(async () => []),
    },
    attempt: {
      create: vi.fn(async () => ({ id: "attempt-1" })),
      findMany: vi.fn(async () =>
        Array.from({ length: options.priorSetupFailures ?? 0 }, () => ({
          status: "setup_failed",
          error: "Run setup failed; retrying",
        })),
      ),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    thread: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.threadId,
        groupId: null,
        historyCompactionSummary: null,
        historyCompactedUpToSeq: null,
        nextMessageSeq: 1,
      })),
    },
    message: {
      findMany: vi.fn(async () =>
        options.attachments && !options.steering
          ? [
              {
                id: "message-1",
                role: "user",
                runId: run.id,
                seq: 1,
                blocks: [attachment],
                steeringMessages: [],
              },
            ]
          : [],
      ),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      count: vi.fn(async () => 0),
    },

    computer: {
      findUnique: vi.fn(async () => COMPUTER_ROW),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findFirst: vi.fn(async () => ({
        state: "running",
        restorePending: false,
        screenGeneration: 0,
      })),
    },
    computerExecutionLease: {
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { runId?: string; fence?: number; expiresAt?: { gt: Date } };
          data: { expiresAt: Date };
        }) => {
          await options.onLeaseWrite?.(data.expiresAt);
          if (
            where.runId !== computerLease.runId ||
            where.fence !== computerLease.fence ||
            (where.expiresAt && computerLease.expiresAt <= where.expiresAt.gt)
          )
            return { count: 0 };
          computerLease.expiresAt = data.expiresAt;
          return { count: 1 };
        },
      ),
    },
    connection: { findMany: vi.fn(async () => []) },
    userModelPreference: { findFirst: vi.fn(async () => null) },
    secret: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
    userModelCredential: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    deploymentSettings: {
      findUnique: vi.fn(async () => ({
        defaultModelProvider: "openrouter",
        defaultModelId: "deepseek/deepseek-v4-flash-0731",
      })),
    },
    taughtSkill: { findMany: vi.fn(async () => []) },
    vaultCredential: { findMany: vi.fn(async () => []) },
    agentSkill: { findMany: vi.fn(async () => []) },
    scratchpadItem: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
    externalEffect: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async () => ({ id: "effect-1" })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () => null),
    },
    artifact: {
      findMany: vi.fn(async () =>
        options.attachments
          ? [
              {
                id: "artifact-1",
                storageKey: "private-storage-key",
                name: attachment.name,
                mimeType: attachment.mimeType,
                size: 4,
              },
            ]
          : [],
      ),
    },
  };
  const sandbox = {
    describe: () => ({
      id: "e2b",
      capabilities: { graphical: false, persistentHome: Boolean(options.onReply) },
    }),
    environment: options.native
      ? vi.fn(async () => {
          if (options.nativeUnavailable) throw new Error("native app is closed");
          return { platform: "win32", home: "C:\\Users\\example", shell: "powershell.exe" };
        })
      : undefined,
    execute: vi.fn(async function* () {
      yield { type: "stdout" as const, data: "ok\n" };
      yield { type: "exit" as const, code: 0 };
    }),
    listFiles: vi.fn(async () => [{ path: "notes.txt", kind: "file", size: 4 }]),
    writeFile: vi.fn(async () => options.onCopy?.()),
    releaseScreen: vi.fn(async () => undefined),
    exportWorkspace: vi.fn(async function* () {
      await options.onExport?.();
      if (options.exportError) throw options.exportError;
      yield* [];
    }),
  };
  if (options.copyFailureOnce)
    sandbox.writeFile.mockRejectedValueOnce(new Error("temporary copy failure"));
  const saveSettled = deferred<void>();
  const cancel = vi.fn(async () => saveSettled.resolve());
  const enqueueIn = vi.fn(async () => undefined);
  const finalizeRun = vi.fn(
    async (input: { enqueueReplyBackups?: (tx: unknown) => Promise<void> }) => {
      await input.enqueueReplyBackups?.(prisma);
      options.onReply?.();
      return { continuationRunId: null };
    },
  );
  const enqueue = vi.fn(async (job: { name: string }) => {
    if (job.name === "computer.checkpoint") saveSettled.resolve();
  });
  const events = {
    append: vi.fn(async () => undefined),
    claimSteering: vi.fn(async () => [
      { id: "steering-1", messageId: "message-2", text: "Look at this", blocks: [attachment] },
    ]),
    finalizeRun,
    pauseRunForTakeover: vi.fn(async () => {
      if (options.takeoverReleased) return { continuationRunId: run.id };
      Object.assign(run, { status: "waiting_takeover", leaseOwner: null, leaseExpiresAt: null });
      return true;
    }),
  };
  const executorInput = executorDeps({
    prisma: fakePrisma(prisma),
    deploymentModelKey: "fake-deployment-key",
    runtime: fakeRuntime(runtimeRun),
    sandbox: options.noSandbox ? new NoneSandboxProvider() : sandbox,
    memoryProviders: {
      resolve: async () => {
        if (options.setupError) throw options.setupError;
        return null;
      },
    },
    artifacts: { get: vi.fn(async () => new Uint8Array([1, 2, 3, 4])) },
    events,
    jobs: { enqueue, enqueueIn, cancel },
    home: {
      describe: () => ({ id: "object-storage" }),
      commit: vi.fn(async () => "fixture-revision"),
    },
    notifications: { send: vi.fn(async () => undefined) },
    shutdownSignal: options.shutdownSignal
      ? AbortSignal.any([options.shutdownSignal, shutdownRelay.signal])
      : undefined,
    checkpointShutdownSignal: options.checkpointShutdownSignal,
  });
  const executor = createRunExecutor(executorInput);

  await executor.continueRun(
    run.id,
    "worker-1",
    options.onRunStarted
      ? () => {
          expect(run.status).toBe("running");
          options.onRunStarted!();
        }
      : undefined,
  );
  const sleepJobs = enqueue.mock.calls
    .map((call) => (call as unknown[])[0] as { name: string })
    .filter((job) => job.name === "computer.sleep");
  const resumeOnNextWorker = async (tool?: { name: string; args: Record<string, unknown> }) => {
    const resumedRuntime = vi.fn(async function* (request: AgentRunRequest) {
      if (tool) await request.executeTool?.(tool.name, tool.args, "exec-resumed");
      yield { type: "text-delta" as const, text: "Resumed." };
      yield { type: "done" as const, text: "Resumed." };
    });
    const resumedFinalize = vi.fn(async () => ({ continuationRunId: null }));
    const resumed = createRunExecutor({
      ...executorInput,
      runtime: fakeRuntime(resumedRuntime),
      events: { ...events, finalizeRun: resumedFinalize },
      shutdownSignal: undefined,
    } as unknown as Parameters<typeof createRunExecutor>[0]);
    await resumed.continueRun(run.id, "worker-2");
    return { runtimeRun: resumedRuntime, finalizeRun: resumedFinalize };
  };
  return {
    finalizeRun,
    sandbox,
    sleepJobs,
    toolResults,
    enqueue,
    enqueueIn,
    saveSettled: saveSettled.promise,
    cancel,
    runtimeRun,
    steeringInputs,
    prisma,
    events,
    run,
    computerLease,
    resumeOnNextWorker,
  };
}

beforeEach(() => {
  sink.events.length = 0;
  installLogger(createLogger({ service: "test", sinks: [sink] }));
  provisionComputer.mockReset();
  provisionComputer.mockResolvedValue(COMPUTER);
});

afterEach(() => {
  vi.clearAllMocks();
  installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
});

describe("run computer provisioning", () => {
  it("retries handed-off setup failures with durable attempt accounting and backoff", async () => {
    const onRunStarted = vi.fn();
    const { run, enqueue, runtimeRun, prisma } = await runRoutine([], {
      setupError: new Error("fixture setup outage"),
      onRunStarted,
    });
    expect(onRunStarted).toHaveBeenCalledExactlyOnceWith();
    expect(runtimeRun).not.toHaveBeenCalled();
    expect(run.status).toBe("queued");
    expect(prisma.attempt.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "setup_failed" }),
      }),
    );
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: "run.continue",
        payload: { runId: run.id },
        availableAt: expect.any(Date),
      }),
    );
  });

  it.each([
    ["the computer provider", new SandboxUnresponsiveError("Boat could not be reached")],
    ["the key manager", new VaultKeyUnavailableError(new Error("fake key manager outage"))],
  ])("spreads retries over minutes while %s is down", async (_name, setupError) => {
    // Every clock read moves on a millisecond, so two separate reads would disagree.
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => (clock += 1));
    try {
      const before = Date.now();
      const { run, enqueue } = await runRoutine([], {
        setupError,
        onRunStarted: vi.fn(),
        priorSetupFailures: 2,
      });

      const [[job]] = enqueue.mock.calls as unknown as [[{ availableAt: Date }]];
      expect(job.availableAt.getTime() - before).toBeGreaterThanOrEqual(60_000);
      expect(job.availableAt.getTime() - Date.now()).toBeLessThanOrEqual(60_000);
      expect(run.wakeAt).toEqual(job.availableAt);
    } finally {
      now.mockRestore();
    }
  });

  it("retains the setup-failure limit after handing off a run", async () => {
    const onRunStarted = vi.fn();
    const { enqueue, finalizeRun } = await runRoutine([], {
      setupError: new Error("fixture setup outage"),
      onRunStarted,
      priorSetupFailures: 7,
    });
    expect(onRunStarted).toHaveBeenCalledExactlyOnceWith();
    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed" }));
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("never starts the computer for a run that does not use it", async () => {
    const { finalizeRun, sandbox, sleepJobs } = await runRoutine([]);

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(sandbox.releaseScreen).not.toHaveBeenCalled();
    expect(sleepJobs).toEqual([]);
  });

  it.each(["file", "image"] as const)(
    "keeps %s attachments lazy and images available to the model",
    async (attachments) => {
      const { finalizeRun, sandbox, runtimeRun } = await runRoutine([], { attachments });
      expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
      expect(provisionComputer).not.toHaveBeenCalled();
      expect(sandbox.writeFile).not.toHaveBeenCalled();
      if (attachments === "image") {
        expect(runtimeRun.mock.calls[0]?.[0].currentTurnImages).toEqual([
          expect.objectContaining({ mimeType: "image/png", data: new Uint8Array([1, 2, 3, 4]) }),
        ]);
      }
      expect(sink.events).toContainEqual(
        expect.objectContaining({ message: "run.computer", reason: "none", ready: false }),
      );
      expect(JSON.stringify(sink.events)).not.toContain("private-upload");
      expect(JSON.stringify(sink.events)).not.toContain("private-storage-key");
    },
  );

  it.each([false, true])(
    "copies pending attachments before the first tool, including steering: %s",
    async (steering) => {
      const { finalizeRun, sandbox } = await runRoutine(
        [
          { name: "list_files", args: { path: "" } },
          { name: "list_files", args: { path: "" } },
        ],
        { attachments: "file", steering },
      );
      expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
      expect(provisionComputer).toHaveBeenCalledOnce();
      expect(sandbox.writeFile).toHaveBeenCalledOnce();
      expect(sandbox.writeFile.mock.invocationCallOrder[0]).toBeLessThan(
        sandbox.listFiles.mock.invocationCallOrder[0]!,
      );
      expect(sink.events.filter((event) => event.message === "computer.requested")).toEqual([
        expect.objectContaining({ reason: "tool", tool: "list_files" }),
      ]);
    },
  );

  it.for([false, true])(
    "times only preparation before first use (later attachment: %s)",
    async (later, { onTestFinished }) => {
      vi.useFakeTimers({ toFake: ["performance"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      provisionComputer.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(80);
        return COMPUTER;
      });
      await runRoutine(
        [
          { name: "list_files", args: { path: "" } },
          { name: "list_files", args: { path: "" } },
        ],
        {
          attachments: "file",
          steering: later,
          steeringAfterFirst: later,
          onCopy: () => vi.advanceTimersByTime(35),
        },
      );
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          message: "run.computer",
          firstUseMs: later ? 80 : 115,
          afterProvisionMs: later ? 0 : 35,
          leaseWaitMs: 0,
        }),
      );
    },
  );

  it("shares provisioning and copies attachments once across parallel tools", async () => {
    const { sandbox, finalizeRun } = await runRoutine(
      [
        { name: "list_files", args: { path: "" } },
        { name: "list_files", args: { path: "" } },
      ],
      { attachments: "file", parallel: true },
    );
    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(provisionComputer).toHaveBeenCalledOnce();
    expect(sandbox.writeFile).toHaveBeenCalledOnce();
    expect(sandbox.listFiles).toHaveBeenCalledTimes(2);
  });

  it("retries a transient attachment copy before a later tool without reprovisioning", async () => {
    const { sandbox, finalizeRun } = await runRoutine(
      [
        { name: "list_files", args: { path: "" } },
        { name: "list_files", args: { path: "" } },
      ],
      { attachments: "file", copyFailureOnce: true, toolFailure: "recover" },
    );
    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(provisionComputer).toHaveBeenCalledOnce();
    expect(sandbox.writeFile).toHaveBeenCalledTimes(2);
    expect(sandbox.listFiles).toHaveBeenCalledOnce();
  });

  it("delivers steering text and inline images without copying onto an already-started computer", async () => {
    const { sandbox, finalizeRun, steeringInputs } = await runRoutine(
      [{ name: "list_files", args: { path: "" } }],
      { attachments: "image", steering: true, steeringAfterFirst: true, copyFailureOnce: true },
    );
    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(provisionComputer).toHaveBeenCalledOnce();
    expect(sandbox.writeFile).not.toHaveBeenCalled();
    expect(steeringInputs).toEqual([
      expect.objectContaining({
        historyText: "Look at this",
        images: [
          expect.objectContaining({ mimeType: "image/png", data: new Uint8Array([1, 2, 3, 4]) }),
        ],
      }),
    ]);
  });

  it("copies steering attachments onto an already-started computer before the next tool", async () => {
    const { sandbox, finalizeRun } = await runRoutine(
      [
        { name: "list_files", args: { path: "" } },
        { name: "list_files", args: { path: "" } },
      ],
      { attachments: "file", steering: true, steeringAfterFirst: true },
    );
    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(provisionComputer).toHaveBeenCalledOnce();
    expect(sandbox.writeFile).toHaveBeenCalledOnce();
    expect(sandbox.writeFile.mock.invocationCallOrder[0]).toBeGreaterThan(
      sandbox.listFiles.mock.invocationCallOrder[0]!,
    );
    expect(sandbox.writeFile.mock.invocationCallOrder[0]).toBeLessThan(
      sandbox.listFiles.mock.invocationCallOrder[1]!,
    );
  });

  it("does not boot for a steering attachment without computer tools", async () => {
    await runRoutine([], { attachments: "image", steering: true });
    expect(provisionComputer).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps native chat lazy when native access is unavailable: %s",
    async (nativeUnavailable) => {
      const { finalizeRun, sandbox } = await runRoutine([], { native: true, nativeUnavailable });
      expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
      expect(provisionComputer).not.toHaveBeenCalled();
      expect(sandbox.environment).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "desktop", botId: "home-1" }),
        expect.anything(),
      );
    },
  );

  it("starts the computer the first time a tool needs it and reuses it", async () => {
    const { finalizeRun, sandbox, sleepJobs, toolResults } = await runRoutine([
      { name: "list_files", args: { path: "" } },
      { name: "list_files", args: { path: "" } },
    ]);

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(provisionComputer).toHaveBeenCalledOnce();
    expect(provisionComputer).toHaveBeenCalledWith(
      expect.anything(),
      "computer-1",
      expect.objectContaining({ runId: "run-1" }),
      "bot",
    );
    expect(sandbox.listFiles).toHaveBeenCalledTimes(2);
    expect(sandbox.listFiles).toHaveBeenCalledWith(COMPUTER, expect.any(String), expect.anything());
    expect(toolResults[0]).toMatchObject({ entries: [{ path: "notes.txt" }] });
    expect(sleepJobs).toHaveLength(1);
    expect(sandbox.releaseScreen).not.toHaveBeenCalled();
  });

  it("runs routine and user shell concurrently without acquiring an exclusive screen lease, and upgrades on exclusive tools", async () => {
    const leaseSpy = vi.spyOn(computerLifecycle, "waitForRunComputerLease");
    try {
      const [routineRun, userRun] = await Promise.all([
        runRoutine([{ name: "shell", args: { command: "echo routine" } }], { trigger: "routine" }),
        runRoutine([{ name: "shell", args: { command: "echo user" } }], { trigger: "user" }),
      ]);
      expect(routineRun.finalizeRun).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "completed" }),
      );
      expect(userRun.finalizeRun).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "completed" }),
      );
      expect(leaseSpy).not.toHaveBeenCalled();
      expect(routineRun.sandbox.releaseScreen).not.toHaveBeenCalled();
      expect(userRun.sandbox.releaseScreen).not.toHaveBeenCalled();
      expect(routineRun.prisma.run.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ computerUseStartedAt: expect.any(Date) }),
        }),
      );

      provisionComputer.mockClear();
      leaseSpy.mockClear();
      const upgraded = await runRoutine([{ name: "shell", args: { command: "echo hi" } }], {
        takeover: true,
      });
      expect(provisionComputer).toHaveBeenCalledOnce();
      expect(leaseSpy).toHaveBeenCalledOnce();
      expect(upgraded.prisma.computerExecutionLease.updateMany).toHaveBeenCalled();
    } finally {
      leaseSpy.mockRestore();
    }
  });

  it("publishes once before a slow remote save and retires its durable retry after export", async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const onReply = vi.fn();
    const running = runRoutine([{ name: "list_files", args: { path: "" } }], {
      attachments: "file",
      onReply,
      onExport: async () => {
        started.resolve();
        await release.promise;
      },
    });
    await started.promise;
    const { finalizeRun, enqueueIn, cancel, run, saveSettled } = await running;
    expect(onReply).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    release.resolve();
    await saveSettled;
    expect(finalizeRun).toHaveBeenCalledOnce();
    const replaceKey = `computer.checkpoint:${run.id}`;
    expect(enqueueIn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: "computer.checkpoint", replaceKey }),
    );
    expect(cancel).toHaveBeenCalledWith(replaceKey);
  });

  it("completes the run when its closing workspace checkpoint fails", async () => {
    const { finalizeRun, sandbox, enqueue, cancel, run, saveSettled } = await runRoutine(
      [{ name: "list_files", args: { path: "" } }],
      {
        attachments: "file",
        onReply: vi.fn(),
        exportError: new Error("Boat API request failed (HTTP 502, sandbox_direct_failed)"),
      },
    );

    await saveSettled;
    expect(sandbox.exportWorkspace).toHaveBeenCalled();
    expect(finalizeRun).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "computer.checkpoint",
        replaceKey: `computer.checkpoint:${run.id}`,
      }),
    );
    expect(cancel).not.toHaveBeenCalled();
    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(sink.events).toContainEqual(
      expect.objectContaining({ level: "warn", message: "computer.checkpoint_deferred" }),
    );
  });

  it("starts the computer before handing its screen to the user", async () => {
    await runRoutine([], { takeover: true });

    expect(provisionComputer).toHaveBeenCalledOnce();
  });

  it("queues the continuation when release wins the race with the takeover pause", async () => {
    // Publishing locks rows with raw SQL, which the fake Prisma client answers with none.
    const publish = vi.spyOn(runMessages, "publishMessage").mockResolvedValue(null);
    try {
      const { enqueue, finalizeRun } = await runRoutine([], {
        takeover: true,
        takeoverReleased: true,
      });
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ name: "run.continue", payload: { runId: "run-1" } }),
      );
      expect(finalizeRun).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
    }
  });

  it.each(["dedicated", "team"] as const)(
    "leaves a %s computer untouched through a takeover and saves it after the resumed turn",
    async (scope) => {
      const publish = vi.spyOn(runMessages, "publishMessage").mockResolvedValue(null);
      try {
        const { computerLease, events, finalizeRun, prisma, resumeOnNextWorker, run, sandbox } =
          await runRoutine(
            [{ name: "list_files", args: { path: "" } }],
            // Copied onto the computer by the first turn only.
            { attachments: "file", steering: true, takeover: true, scope },
          );
        const suspending = expect.objectContaining({
          data: expect.objectContaining({ state: "suspending" }),
        });

        expect(run.status).toBe("waiting_takeover");
        expect(finalizeRun).not.toHaveBeenCalled();
        expect(sandbox.writeFile).toHaveBeenCalledOnce();
        // Saving would close the page the user was asked to handle.
        expect(sandbox.exportWorkspace).not.toHaveBeenCalled();
        expect(prisma.computer.updateMany).not.toHaveBeenCalledWith(suspending);
        // The card invites the user in, so the computer is already held for them.
        const card = publish.mock.calls.findIndex(([, , , blocks]) =>
          blocks.some((block) => block.kind === "computer"),
        );
        const cardOrder = publish.mock.invocationCallOrder[card]!;
        const leaseWrites = prisma.computerExecutionLease.updateMany.mock;
        expect(leaseWrites.calls).toHaveLength(1);
        expect(minutesUntil(computerLease.expiresAt)).toBe(HELD_FOR_TAKEOVER_MINUTES);
        expect(leaseWrites.invocationCallOrder[0]).toBeLessThan(cardOrder);
        expect(cardOrder).toBeLessThan(events.pauseRunForTakeover.mock.invocationCallOrder[0]!);

        Object.assign(run, { status: "queued", checkpoint: "takeover" });
        // Reading the computer marks nothing changed, so only the takeover calls for a save.
        const resumed = await resumeOnNextWorker({ name: "list_files", args: { path: "" } });

        expect(sandbox.exportWorkspace).toHaveBeenCalledOnce();
        expect(resumed.finalizeRun).toHaveBeenCalledWith(
          expect.objectContaining({ outcome: "completed" }),
        );
        if (scope === "team") expect(prisma.computer.updateMany).toHaveBeenCalledWith(suspending);
      } finally {
        publish.mockRestore();
      }
    },
  );

  it.each([
    { checkpoint: "takeover", state: "running", providerRef: "sandbox-1", saves: 1 },
    { checkpoint: "takeover-skipped", state: "running", providerRef: "sandbox-1", saves: 1 },
    { checkpoint: "takeover", state: "suspended", providerRef: "sandbox-1", saves: 0 },
    { checkpoint: "takeover-skipped", state: "running", providerRef: null, saves: 0 },
  ])(
    "saves $saves times after a text-only $checkpoint resume of a $state computer ($providerRef)",
    async ({ checkpoint, state, providerRef, saves }) => {
      const publish = vi.spyOn(runMessages, "publishMessage").mockResolvedValue(null);
      try {
        const { prisma, resumeOnNextWorker, run, sandbox } = await runRoutine([], {
          takeover: true,
        });
        expect(run.status).toBe("waiting_takeover");
        provisionComputer.mockClear();
        prisma.computer.findUnique.mockResolvedValue({ ...COMPUTER_ROW, state, providerRef });

        Object.assign(run, { status: "queued", checkpoint });
        const resumed = await resumeOnNextWorker();

        expect(resumed.finalizeRun).toHaveBeenCalledWith(
          expect.objectContaining({ outcome: "completed" }),
        );
        expect(sandbox.exportWorkspace).toHaveBeenCalledTimes(saves);
        expect(provisionComputer).not.toHaveBeenCalled();
      } finally {
        publish.mockRestore();
      }
    },
  );

  it.each([
    { scope: "dedicated", retaken: "before" },
    { scope: "dedicated", retaken: "during" },
    { scope: "team", retaken: "before" },
    { scope: "team", retaken: "during" },
  ] as const)(
    "does not save a $scope computer the user retook $retaken the closing check of a text-only resume",
    async ({ scope, retaken }) => {
      const publish = vi.spyOn(runMessages, "publishMessage").mockResolvedValue(null);
      try {
        const { prisma, resumeOnNextWorker, run, sandbox } = await runRoutine([], {
          takeover: true,
          scope,
        });
        if (retaken === "before")
          prisma.computer.findUnique.mockResolvedValue({
            ...COMPUTER_ROW,
            controlHolder: "user",
            controlLeaseId: "control-1",
            controlLeaseExpiresAt: new Date(Date.now() + 60_000),
          });
        else prisma.computer.updateMany.mockResolvedValue({ count: 0 });

        Object.assign(run, { status: "queued", checkpoint: "takeover" });
        const resumed = await resumeOnNextWorker();

        expect(resumed.finalizeRun).toHaveBeenCalledWith(
          expect.objectContaining({ outcome: "completed" }),
        );
        expect(sandbox.exportWorkspace).not.toHaveBeenCalled();
        const claims = (prisma.computer.updateMany.mock.calls as unknown[][]).filter(
          ([args]) => (args as { data: { state?: string } }).data.state === "suspending",
        );
        expect(claims).toHaveLength(retaken === "during" ? 1 : 0);
      } finally {
        publish.mockRestore();
      }
    },
  );

  it.each(["dedicated", "team"] as const)(
    "does not save a %s computer the user retook after a resumed turn listed its files",
    async (scope) => {
      const publish = vi.spyOn(runMessages, "publishMessage").mockResolvedValue(null);
      try {
        const { prisma, resumeOnNextWorker, run, sandbox } = await runRoutine([], {
          takeover: true,
          scope,
        });
        sandbox.listFiles.mockImplementationOnce(async () => {
          // The user takes the screen, so the closing save's claim finds no free computer.
          prisma.computer.updateMany.mockResolvedValue({ count: 0 });
          return [];
        });

        Object.assign(run, { status: "queued", checkpoint: "takeover" });
        const resumed = await resumeOnNextWorker({ name: "list_files", args: { path: "" } });

        expect(sandbox.listFiles).toHaveBeenCalledOnce();
        expect(resumed.finalizeRun).toHaveBeenCalledWith(
          expect.objectContaining({ outcome: "completed" }),
        );
        expect(sandbox.exportWorkspace).not.toHaveBeenCalled();
        expect(prisma.computer.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              OR: expect.arrayContaining([{ controlHolder: { not: "user" } }]),
            }),
            data: expect.objectContaining({ state: "suspending" }),
          }),
        );
      } finally {
        publish.mockRestore();
      }
    },
  );

  it("keeps heartbeats from shortening the computer's takeover hold", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const renewal = deferred();
    const leaseMinutes: number[] = [];
    // The first beat lands as the takeover begins, the second once the computer is held.
    provisionComputer.mockImplementation(async () => {
      vi.advanceTimersByTime(60_000);
      return COMPUTER;
    });
    const publish = vi.spyOn(runMessages, "publishMessage").mockImplementation(async () => {
      vi.advanceTimersByTime(60_000);
      return null;
    });
    const running = runRoutine([], {
      takeover: true,
      onLeaseWrite: (expiresAt) => {
        leaseMinutes.push(minutesUntil(expiresAt));
        // The first beat's renewal is slow to land.
        return leaseMinutes.length === 1 ? renewal.promise : undefined;
      },
    });
    try {
      await vi.waitFor(() => expect(leaseMinutes).toEqual([5]));
      for (let turn = 0; turn < 5; turn += 1) await flush();
      expect(leaseMinutes).toEqual([5]);

      renewal.resolve();
      const { computerLease, prisma, run } = await running;

      expect(run.status).toBe("waiting_takeover");
      expect(publish).toHaveBeenCalledOnce();
      expect(leaseMinutes).toEqual([5, HELD_FOR_TAKEOVER_MINUTES]);
      expect(minutesUntil(computerLease.expiresAt)).toBe(HELD_FOR_TAKEOVER_MINUTES);
      // The run's own lease is renewed as the takeover begins, then by both beats.
      const runRenewals = prisma.run.updateMany.mock.calls.filter(
        ([{ data }]) => Object.keys(data).join() === "leaseExpiresAt",
      );
      expect(runRenewals).toHaveLength(3);
    } finally {
      renewal.resolve();
      await running;
      publish.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not save the computer after a turn that ran while the user has the screen", async () => {
    const publish = vi.spyOn(runMessages, "publishMessage").mockResolvedValue(null);
    try {
      const { resumeOnNextWorker, run, sandbox } = await runRoutine([], {
        attachments: "file",
        takeover: true,
      });
      expect(run.status).toBe("waiting_takeover");

      const held = await resumeOnNextWorker({ name: "list_files", args: { path: "" } });

      // Each turn copied the attachment, so the held one had something to save.
      expect(sandbox.writeFile).toHaveBeenCalledTimes(2);
      expect(held.finalizeRun).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "completed" }),
      );
      expect(sandbox.exportWorkspace).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
    }
  });

  it("restarts the idle timer when it asks the user to take over", async () => {
    const { sleepJobs } = await runRoutine([], { takeover: true });

    // One from starting the computer, one from the takeover request.
    expect(sleepJobs).toHaveLength(2);
  });

  it("keeps setup-failure retry semantics when the computer cannot start", async () => {
    provisionComputer.mockRejectedValue(new Error("provider unavailable"));

    await expect(runRoutine([{ name: "list_files", args: { path: "" } }])).rejects.toThrow(
      "Run setup failed; retrying",
    );
    expect(provisionComputer).toHaveBeenCalledOnce();
    expect(sink.events).toContainEqual(
      expect.objectContaining({ level: "error", message: "run.setup_failed" }),
    );
  });

  it.each([
    ["a computer provider", new SandboxUnresponsiveError("Boat could not be reached")],
    ["the key manager", new VaultKeyUnavailableError(new Error("fake key manager outage"))],
  ])("retries setup after an outage at %s without an error report", async (_name, outage) => {
    provisionComputer.mockRejectedValue(outage);

    await expect(runRoutine([{ name: "list_files", args: { path: "" } }])).rejects.toThrow(
      "Run setup failed; retrying",
    );
    expect(sink.events).toContainEqual(
      expect.objectContaining({ level: "warn", message: "run.setup_failed" }),
    );
    expect(sink.events.filter((event) => event.level === "error")).toEqual([]);
  });

  it("does not report setup that a lost run lease aborted", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      provisionComputer.mockImplementation(
        async (
          deps: { prisma: { run: { updateMany: ReturnType<typeof vi.fn> } } },
          _id: string,
          context: { signal: AbortSignal },
        ) => {
          deps.prisma.run.updateMany.mockResolvedValueOnce({ count: 0 });
          vi.advanceTimersByTime(60_000);
          await new Promise((resolve) => context.signal.addEventListener("abort", resolve));
          throw context.signal.reason;
        },
      );

      await runRoutine([{ name: "list_files", args: { path: "" } }]).catch(() => undefined);
    } finally {
      vi.useRealTimers();
    }
    expect(provisionComputer).toHaveBeenCalledOnce();
    expect(sink.events).toContainEqual(
      expect.objectContaining({ level: "warn", message: "run.setup_failed" }),
    );
    expect(sink.events.filter((event) => event.level === "error")).toEqual([]);
  });

  it("fails the run instead of retrying once setup has failed too many times in a row", async () => {
    provisionComputer.mockRejectedValue(new Error("provider unavailable"));

    const { finalizeRun, enqueue, prisma } = await runRoutine(
      [{ name: "list_files", args: { path: "" } }],
      { priorSetupFailures: 7 },
    );

    // The run says its computer failed, never that the model provider did.
    expect(finalizeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "failed", error: COMPUTER_START_FAILED_ERROR }),
    );
    expect(enqueue).not.toHaveBeenCalled();
    // Busy-computer and database waits between failures neither count nor reset the streak.
    expect(prisma.attempt.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ NOT: { status: "setup_failed", error: null } }),
      }),
    );
  });

  it("fails the run at once, saying to Recover, when its computer stays damaged", async () => {
    provisionComputer.mockRejectedValue(new SandboxDamagedError());

    const { finalizeRun, enqueue, prisma } = await runRoutine([
      { name: "list_files", args: { path: "" } },
    ]);

    expect(provisionComputer).toHaveBeenCalledOnce();
    expect(finalizeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "failed", error: COMPUTER_DAMAGED_ERROR }),
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(prisma.attempt.findMany).not.toHaveBeenCalled();
  });

  it("names the provider account refusal behind a start that also failed to roll back", async () => {
    const refusal = new SandboxProviderAccountError();
    provisionComputer.mockRejectedValue(
      new AggregateError([refusal, new Error("rollback failed")], "Computer provisioning failed"),
    );

    const { finalizeRun, enqueue } = await runRoutine([{ name: "list_files", args: { path: "" } }]);

    expect(provisionComputer).toHaveBeenCalledOnce();
    expect(finalizeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "failed", error: refusal.message }),
    );
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([undefined, "abort", "recover"] as const)(
    "finishes rate-limited runs without retrying when the model handles tool failure as %s",
    async (toolFailure) => {
      const error = new SandboxRateLimitError({ cause: new Error("Provider account limit") });
      provisionComputer.mockRejectedValue(error);

      const { finalizeRun, enqueue } = await runRoutine(
        [{ name: "list_files", args: { path: "" } }],
        { toolFailure },
      );

      expect(provisionComputer).toHaveBeenCalledOnce();
      expect(finalizeRun).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ outcome: "failed", error: error.message }),
      );
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it("requeues a run aborted by shutdown so the next worker resumes it", async () => {
    const { finalizeRun, prisma, run, enqueue, resumeOnNextWorker } = await runRoutine(
      [{ name: "list_files", args: { path: "" } }],
      {
        toolFailure: "abort",
        shutdownSignal: new AbortController().signal,
      },
    );

    expect(finalizeRun).not.toHaveBeenCalled();
    expect(run).toMatchObject({
      status: "queued",
      leaseOwner: null,
      leaseExpiresAt: null,
      wakeAt: expect.any(Date),
    });
    expect(prisma.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "run-1",
          status: "running",
          leaseOwner: "worker-1",
        }),
        data: expect.objectContaining({ status: "queued", leaseOwner: null, leaseExpiresAt: null }),
      }),
    );
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "run-1" } }),
    );
    expect(prisma.attempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "interrupted" }) }),
    );

    const resumed = await resumeOnNextWorker();
    expect(resumed.runtimeRun).toHaveBeenCalled();
    expect(resumed.finalizeRun).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "completed" }),
    );
  });

  it("requeues a run whose stream ends after shutdown instead of completing it", async () => {
    const { finalizeRun, prisma, run, enqueue } = await runRoutine([], {
      shutdownSignal: new AbortController().signal,
    });

    expect(finalizeRun).not.toHaveBeenCalled();
    expect(run.status).toBe("queued");
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "run-1" } }),
    );
    expect(prisma.attempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "interrupted" }) }),
    );
  });

  it("does not claim a run when the worker is already shutting down", async () => {
    const shutdown = new AbortController();
    shutdown.abort();
    const { runtimeRun, run, enqueue, finalizeRun } = await runRoutine([], {
      shutdownSignal: shutdown.signal,
    });

    expect(runtimeRun).not.toHaveBeenCalled();
    expect(finalizeRun).not.toHaveBeenCalled();
    expect(run.status).toBe("queued");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("requeues a run when shutdown lands before the model starts", async () => {
    const shutdown = new AbortController();
    const { runtimeRun, finalizeRun, run, enqueue } = await runRoutine([], {
      shutdownSignal: shutdown.signal,
      onRunStarted: () => shutdown.abort(),
    });

    expect(runtimeRun).not.toHaveBeenCalled();
    expect(finalizeRun).not.toHaveBeenCalled();
    expect(run).toMatchObject({ status: "queued", leaseOwner: null, leaseExpiresAt: null });
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "run-1" } }),
    );
  });

  it("keeps a workspace restore running past the turn drain until the transfer drain ends", async () => {
    const turnDrain = new AbortController();
    const transferDrain = new AbortController();
    let restoreSignalAbortedDuringRestore: boolean | undefined;
    provisionComputer.mockImplementationOnce(async (_deps, _id, context, _holder, onProgress) => {
      await onProgress?.("restoring");
      turnDrain.abort();
      restoreSignalAbortedDuringRestore = context.signal.aborted;
      return { ...COMPUTER, started: true };
    });

    const { finalizeRun, run, enqueue } = await runRoutine(
      [{ name: "list_files", args: { path: "" } }],
      {
        shutdownSignal: turnDrain.signal,
        checkpointShutdownSignal: transferDrain.signal,
      },
    );

    expect(restoreSignalAbortedDuringRestore).toBe(false);
    expect(finalizeRun).not.toHaveBeenCalled();
    expect(run).toMatchObject({ status: "queued", leaseOwner: null, leaseExpiresAt: null });
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "run-1" } }),
    );
  });

  it("still fails an aborted run when the worker is not shutting down", async () => {
    const { finalizeRun, run, enqueue } = await runRoutine(
      [{ name: "list_files", args: { path: "" } }],
      { toolFailure: "abort" },
    );

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed" }));
    expect(run.status).not.toBe("queued");
    expect(continueJobs(enqueue)).toEqual([]);
  });

  it("keeps a successor's sleep schedule when a routine loses its lease after waking", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      provisionComputer.mockResolvedValue({ ...COMPUTER, started: true });
      const { sleepJobs, finalizeRun, sandbox } = await runRoutine(
        [{ name: "list_files", args: { path: "" } }],
        { replacedAfterTools: true },
      );
      expect(sandbox.listFiles).toHaveBeenCalledOnce();
      expect(finalizeRun).not.toHaveBeenCalled();
      // The original wake scheduled a fallback. Stale cleanup must not replace a later job.
      expect(sleepJobs).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a user-stopped run cancelled", async () => {
    const { finalizeRun, run, enqueue } = await runRoutine([], { cancelRun: true });

    expect(finalizeRun).not.toHaveBeenCalled();
    expect(run.status).toBe("cancelled");
    expect(continueJobs(enqueue)).toEqual([]);
  });

  it("does not requeue a run the user stopped while the worker is shutting down", async () => {
    const { finalizeRun, run, enqueue } = await runRoutine([], {
      cancelRun: true,
      shutdownSignal: new AbortController().signal,
    });

    expect(finalizeRun).not.toHaveBeenCalled();
    expect(run.status).toBe("cancelled");
    expect(continueJobs(enqueue)).toEqual([]);
  });

  it("hides computer tools and prompts when the deployment uses NoneSandboxProvider", async () => {
    const { finalizeRun, runtimeRun, toolResults } = await runRoutine(
      [
        { name: "shell", args: { command: "pwd" } },
        { name: "render_plot", args: { spec: {} } },
      ],
      { noSandbox: true, attachments: "file" },
    );

    expect(provisionComputer).not.toHaveBeenCalled();
    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(toolResults).toEqual([
      { error: "shell is not available because no computer is configured for this bot." },
      { error: "render_plot is not available because no computer is configured for this bot." },
    ]);
    const request = runtimeRun.mock.calls[0]?.[0] as AgentRunRequest;
    const offeredNames = request.tools.map((tool) => tool.name);
    for (const name of COMPUTER_TOOL_NAMES) expect(offeredNames).not.toContain(name);
    expect(request.instructions).not.toContain("You have a persistent");
    expect(request.instructions).not.toContain("Use the computer");
    expect(request.instructions).not.toContain("private home");
    expect(request.instructions).not.toContain("request_takeover");
    expect(request.instructions).not.toContain("render_plot");
    expect(request.instructions).not.toContain("When your shell commands need a secret value");
    expect(request.prompt).not.toContain("Attachments will be copied");
  });
});

function continueJobs(enqueue: { mock: { calls: unknown[][] } }) {
  return enqueue.mock.calls
    .map((call) => call[0] as { name?: string })
    .filter((job) => job?.name === "run.continue");
}
