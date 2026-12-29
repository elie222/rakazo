import { describe, expect, it, vi } from "vitest";
import { stopTeammateJob } from "./stop-teammate.js";

function makeDeps(runs: Array<Record<string, unknown>>) {
  const updateManyAndReturn = vi
    .fn()
    .mockImplementation(async ({ where }: { where: { id?: { in?: string[] } } }) => {
      const allowed = new Set(where.id?.in ?? []);
      return runs
        .filter((r) => allowed.has(String(r.id)))
        .map(({ sourceMessage: _sm, ...rest }) => rest);
    });
  const appendEvent = vi.fn().mockResolvedValue({ seq: 7 });
  const deleteEvents = vi.fn().mockResolvedValue({ count: 0 });
  const clearExternalEffects = vi.fn().mockResolvedValue({ count: 0 });
  const updateRun = vi.fn().mockResolvedValue({});
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    run: {
      findMany: vi.fn().mockResolvedValue(runs),
      findUnique: vi.fn().mockResolvedValue({
        status: "cancelled",
        spaceId: "space-1",
        threadId: "thread-worker",
        botId: "bot-worker",
      }),
      updateManyAndReturn,
      updateMany: updateRun,
    },
    computerExecutionLease: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    computer: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    externalEffect: {
      updateMany: clearExternalEffects,
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    runSecret: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    secret: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    runContinuation: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    approvalRequest: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    attempt: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    task: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    question: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    pendingApproval: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    event: {
      create: appendEvent,
      findFirst: vi.fn().mockResolvedValue({ seq: 6 }),
      deleteMany: deleteEvents,
    },
    thread: {
      update: vi.fn().mockResolvedValue({ eventSeq: 7 }),
    },
    message: {
      create: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
  const notify = vi.fn();
  const publishSpaceChange = vi.fn();
  const prisma = {
    bot: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "bot-lead",
          name: "Lead",
          conversationMode: "shared",
          access: "all",
          thread: { id: "thread-lead" },
        },
        {
          id: "bot-worker",
          name: "Worker",
          conversationMode: "shared",
          access: "all",
          thread: { id: "thread-worker" },
        },
      ]),
    },
    thread: {
      findUnique: vi.fn().mockResolvedValue({ memberUserId: null, helperBotId: null }),
    },
    computerExecutionLease: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    $transaction: vi
      .fn()
      .mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  return {
    deps: {
      prisma: prisma as never,
      sandbox: {} as never,
      events: { notify, publishSpaceChange },
    },
    tx,
    notify,
  };
}

describe("stopTeammateJob", () => {
  it("cancels only working bot_message runs sent by the calling bot", async () => {
    const runs = [
      {
        id: "run-own",
        taskId: "task-1",
        botId: "bot-worker",
        userId: "user-1",
        spaceId: "space-1",
        threadId: "thread-worker",
        trigger: "bot_message",
        sourceMessageId: "msg-own",
        routineId: null,
        routine: null,
        sourceMessage: {
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: "bot-lead",
              fromBotName: "Lead",
              text: "work",
            },
          ],
        },
      },
      {
        id: "run-other-bot",
        taskId: "task-2",
        botId: "bot-worker",
        userId: "user-1",
        spaceId: "space-1",
        threadId: "thread-worker",
        trigger: "bot_message",
        sourceMessageId: "msg-other",
        routineId: null,
        routine: null,
        sourceMessage: {
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: "bot-other",
              fromBotName: "Other",
              text: "work",
            },
          ],
        },
      },
    ];
    const { deps, tx, notify } = makeDeps(runs);

    const result = await stopTeammateJob(
      deps,
      { spaceId: "space-1", threadId: "thread-lead", userId: "user-1" },
      { id: "bot-lead", name: "Lead" },
      { bot_id: "bot-worker" },
    );

    expect(result).toEqual({
      ok: true,
      botId: "bot-worker",
      name: "Worker",
      stoppedCount: 1,
      runIds: ["run-own"],
    });
    expect(tx.run.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ["run-own"] } }),
        data: expect.objectContaining({ status: "cancelled" }),
      }),
    );
    expect(tx.message.create).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalled();
  });

  it("refuses to stop a bot's own chat", async () => {
    const { deps } = makeDeps([]);
    const result = await stopTeammateJob(
      deps,
      { spaceId: "space-1", threadId: "thread-lead", userId: "user-1" },
      { id: "bot-lead", name: "Lead" },
      { bot_id: "bot-lead" },
    );
    expect(result).toEqual({
      ok: false,
      error: "a bot cannot stop its own chat with stop_teammate",
    });
  });

  it("reports stoppedCount 0 when no matching delegated runs are active", async () => {
    const { deps, tx } = makeDeps([]);
    const result = await stopTeammateJob(
      deps,
      { spaceId: "space-1", threadId: "thread-lead", userId: "user-1" },
      { id: "bot-lead", name: "Lead" },
      { confirm_name: "Worker" },
    );
    expect(result).toEqual({
      ok: true,
      botId: "bot-worker",
      name: "Worker",
      stoppedCount: 0,
      runIds: [],
    });
    expect(tx.run.updateManyAndReturn).not.toHaveBeenCalled();
    expect(tx.message.create).not.toHaveBeenCalled();
  });
});
