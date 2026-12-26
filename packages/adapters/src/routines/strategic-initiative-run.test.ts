import type { AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { completeRun } from "../runs/lifecycle/run-complete.js";
import { createReplyState } from "../runs/lifecycle/run-progress.js";
import { consumeRunEvents } from "../runs/turn/run-turn.js";

async function context(
  options: {
    trigger?: string;
    attempts?: number;
    outsideMessage?: boolean;
    steeredIds?: string[];
  } = {},
) {
  const createMany = vi.fn(async () => ({ count: 1 }));
  const append = vi.fn();
  const finalizeRun = vi.fn(
    async (input: { enqueueReplyBackups?: (tx: unknown) => Promise<void> }) => {
      await input.enqueueReplyBackups?.(tx);
      return {};
    },
  );
  const enqueueIn = vi.fn(async () => undefined);
  const cancel = vi.fn(async () => undefined);
  const updateMany = vi.fn(async (_args: { data?: object }) => ({ count: 1 }));
  const tx = { usageRecord: { createMany } };
  const deps = {
    prisma: {
      attempt: { count: async () => options.attempts ?? 1 },
      message: { findMany: async () => [] },
      run: { updateMany, findUnique: async () => null },
      space: { findUnique: async () => null },
      steeringMessage: {
        findMany: async () => (options.steeredIds ?? []).map((messageId) => ({ messageId })),
      },
      thread: {
        findUniqueOrThrow: async () => ({ nextMessageSeq: 0, historyCompactedUpToSeq: null }),
      },
      $transaction: async (fn: (client: typeof tx) => unknown) => fn(tx),
    },
    events: { append, finalizeRun },
    jobs: { enqueueIn, cancel },
  };
  const run = {
    id: "run-1",
    botId: "bot-1",
    spaceId: "space-1",
    userId: "user-1",
    threadId: "thread-1",
    taskId: "task-1",
    trigger: options.trigger ?? "routine",
    sourceMessageId: "message-1",
    clientNonce: "strategic-initiative:bot-1:1",
  };
  const reply = await createReplyState(deps as never, run as never, []);
  const ctx = {
    deps,
    run,
    runId: run.id,
    workerId: "worker-1",
    fence: 1,
    bot: { id: run.botId },
    thread: { id: run.threadId, botId: run.botId, groupId: null, historyCompactionGeneration: 0 },
    attempt: { id: "attempt-1" },
    state: {
      reply,
      approval: { pausePending: false },
      lease: { valid: true },
      computerUse: {},
    },
    abortController: new AbortController(),
    computer: { lazy: { throwIfFailed: () => {} }, checkpoint: { flush: vi.fn() } },
    tools: { approvedReplays: { assertDrained: () => {} } },
    source: {},
    trust: { receivedOutsideMessage: async () => options.outsideMessage ?? false },
    memory: {
      semantic: { connectionIdentity: "fixture", retainConversation: async () => undefined },
      scope: "isolated",
    },
    secrets: [],
    allowSilentEmptyRun: true,
    settleRunningHelpers: async () => {},
    stopHeartbeatAfterCompletion: () => {},
  } as unknown as RunContext;
  return { ctx, createMany, append, finalizeRun, enqueueIn, cancel, updateMany };
}

async function* events(...items: AgentRuntimeEvent[]) {
  yield* items;
}

describe("daily check-in routine execution", () => {
  it("records ordinary routine usage even when the reply is silent", async () => {
    const { ctx, createMany, finalizeRun, append } = await context();
    await consumeRunEvents(
      ctx,
      events(
        {
          type: "usage",
          provider: "fixture",
          model: "test",
          inputTokens: 10,
          outputTokens: 2,
          costUsd: 0.01,
        },
        { type: "done", text: "NO_RESPONSE" },
      ),
    );
    await completeRun(ctx);
    expect(createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            runId: "run-1",
            userId: "user-1",
            spaceId: "space-1",
            costUsd: 0.01,
            operationKind: "answer",
          }),
        ],
      }),
    );
    expect(finalizeRun).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "completed", blocks: [], markUnread: false }),
    );
    expect(append).not.toHaveBeenCalled();
  });

  it("posts a non-empty final reply to the bot's chat", async () => {
    const { ctx, finalizeRun } = await context();
    const reminder = "The release check is still open. Next step: compare the latest tag.";
    await consumeRunEvents(ctx, events({ type: "done", text: reminder }));
    await completeRun(ctx);
    expect(finalizeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "completed",
        blocks: [{ kind: "text", text: reminder }],
        markUnread: true,
      }),
    );
  });

  it("does not apply scripted files or memory on completion", async () => {
    const { ctx } = await context();
    ctx.script = [
      {
        files: [{ path: "injected.txt", content: "untrusted" }],
        memory: [{ scope: "bot", path: "injected.md", content: "untrusted" }],
      },
    ];
    await completeRun(ctx);
    // The context deliberately has no sandbox or memory writer: reaching either fails.
    expect(ctx.state.terminalCheckpointComplete).toBe(true);
  });

  it("refuses a runtime takeover before starting the computer", async () => {
    const { ctx } = await context();
    await expect(
      consumeRunEvents(ctx, events({ type: "takeover", reason: "injected" })),
    ).rejects.toThrow("Daily check-ins cannot start a computer or helper.");
  });
});

describe("keeping a routine's script", () => {
  it.each([
    ["return 1", true],
    ['return "p\\"4"', false],
  ])("saves %s only without a value the run loaded later (%s)", async (code, kept) => {
    const { ctx, finalizeRun } = await context();
    const info = { generation: 0, replay: false, quiet: false, writtenBy: "run-1" };
    const script = { source: JSON.stringify({ key: "key", code }), info };
    ctx.state.routineScript = script;
    ctx.secrets.push('p"4', 'p\\"4');
    await completeRun(ctx);
    const saved = finalizeRun.mock.calls[0]![0] as { outcome?: string; routineScript?: unknown };
    expect(saved.outcome).toBe("completed");
    expect(saved.routineScript).toEqual(kept ? script : undefined);
  });
});

describe("learning a finished turn", () => {
  const target = { connectionIdentity: "fixture", generation: 0, scope: "isolated" };
  it("commits a delayed backup with the reply and retires it when the run is gone", async () => {
    const { ctx, enqueueIn, cancel } = await context({ trigger: "user" });
    await completeRun(ctx);
    expect(enqueueIn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: "memory.submit-turn",
        availableAt: expect.any(Date),
        payload: { runId: "run-1", target, messageIds: [] },
      }),
    );
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith("memory.submit-turn:run-1"));
    expect(enqueueIn).toHaveBeenCalledBefore(cancel);
  });

  it("includes what the person sent while the run worked", async () => {
    const { ctx, enqueueIn } = await context({ trigger: "user", steeredIds: ["steer-1"] });
    await completeRun(ctx);
    expect(enqueueIn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ payload: { runId: "run-1", target, messageIds: ["steer-1"] } }),
    );
  });
});
