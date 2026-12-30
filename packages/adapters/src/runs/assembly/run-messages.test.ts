import type { MessageBlock } from "@rakazo/contracts";
import { Prisma, RunHistoryWriteError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { publishOrReplaceRunBlock, redactBlocks } from "./run-messages.js";

function setupThreadStore(options: { runStatus?: string; leaseFence?: number } = {}) {
  let nextMessageSeq = 1;
  let nextEventSeq = 1;
  const messages: Array<{
    id: string;
    threadId: string;
    runId: string;
    role: string;
    seq: number;
    blocks: MessageBlock[];
  }> = [];
  const events: Array<{ seq: number; type: string; payload: Record<string, unknown> }> = [];
  const callOrder: string[] = [];

  const tx = {
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const { sql } = Prisma.sql(strings, ...values);
      if (sql.includes('FROM "threads"') && sql.includes("FOR UPDATE"))
        callOrder.push("lock-thread");
      return [{ id: "row-1" }];
    }),
    thread: {
      update: vi.fn(
        async ({ data }: { data: { nextMessageSeq?: unknown; nextEventSeq?: unknown } }) => {
          if (data.nextMessageSeq) nextMessageSeq += 1;
          if (data.nextEventSeq) nextEventSeq += 1;
          return { nextMessageSeq, nextEventSeq, spaceId: "space-1" };
        },
      ),
    },
    run: {
      findUnique: vi.fn(async () => ({
        status: options.runStatus ?? "running",
        startedAt: new Date(),
        firstResponseAt: new Date(),
        userId: "user-1",
        leaseOwner: "worker-1",
        leaseFence: options.leaseFence ?? 1,
      })),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    spaceMember: { findMany: vi.fn(async () => []) },
    threadRead: { upsert: vi.fn(async () => ({})) },
    message: {
      findMany: vi.fn(
        async ({ where }: { where: { threadId: string; runId: string; role: string } }) => {
          callOrder.push("find-messages");
          return messages
            .filter(
              (m) =>
                m.threadId === where.threadId && m.runId === where.runId && m.role === where.role,
            )
            .sort((a, b) => b.seq - a.seq)
            .map((m) => ({ id: m.id, blocks: m.blocks }));
        },
      ),
      create: vi.fn(
        async ({
          data,
        }: {
          data: {
            threadId: string;
            runId: string;
            role: string;
            seq: number;
            blocks: MessageBlock[];
          };
        }) => {
          callOrder.push("create-message");
          const created = {
            id: `msg-${messages.length + 1}`,
            threadId: data.threadId,
            runId: data.runId,
            role: data.role,
            seq: data.seq,
            blocks: data.blocks,
          };
          messages.push(created);
          return created;
        },
      ),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: { blocks: MessageBlock[] } }) => {
          callOrder.push("update-message");
          const found = messages.find((m) => m.id === where.id);
          if (!found) throw new Error(`Missing message ${where.id}`);
          found.blocks = data.blocks;
          return { ...found };
        },
      ),
    },
    event: {
      create: vi.fn(
        async ({
          data,
        }: {
          data: { seq: number; type: string; payload: Record<string, unknown> };
        }) => {
          events.push({ seq: data.seq, type: data.type, payload: data.payload });
          return { seq: data.seq };
        },
      ),
    },
  };

  const notify = vi.fn(async () => {});
  const deps = {
    prisma: {
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    },
    events: { notify },
    runLease: { runId: "run-1", owner: "worker-1", fence: 1 },
  } as unknown as ExecutorDeps;

  return { deps, tx, messages, events, callOrder, notify };
}

const run = {
  id: "run-1",
  spaceId: "space-1",
  threadId: "thread-1",
  botId: "bot-1",
  trigger: "user",
};

describe("publishOrReplaceRunBlock", () => {
  it("locks the thread row first, posts a new block, then updates a matching block in place", async () => {
    const { deps, messages, events, callOrder, notify } = setupThreadStore();
    const draft: MessageBlock = {
      kind: "chart",
      name: "plot-1.png",
      spec: { title: "Daily sessions", width: 400 },
      data: [{ day: 1, value: 10 }],
    };
    const revised: MessageBlock = {
      kind: "chart",
      name: "plot-2.png",
      spec: { title: "Daily sessions", width: 640 },
      data: [{ day: 1, value: 12 }],
    };

    const first = await publishOrReplaceRunBlock(
      deps,
      run,
      draft,
      (entry) => entry.kind === "chart",
    );
    expect(first?.id).toBe("msg-1");
    expect(callOrder.slice(0, 3)).toEqual(["lock-thread", "find-messages", "create-message"]);
    expect(events.map((event) => event.type)).toEqual(["thread.message.created"]);

    const second = await publishOrReplaceRunBlock(
      deps,
      run,
      revised,
      (entry) => entry.kind === "chart",
    );
    expect(second?.id).toBe("msg-1");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.blocks).toEqual([revised]);
    expect(events.map((event) => event.type)).toEqual([
      "thread.message.created",
      "thread.message.updated",
    ]);
    expect(events[1]?.payload).toEqual({
      messageId: "msg-1",
      role: "bot",
      blocks: [revised],
    });
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("keeps charts from different runs separate", async () => {
    const { deps, messages } = setupThreadStore();
    const chart: MessageBlock = {
      kind: "chart",
      name: "sessions.png",
      spec: { title: "Daily sessions" },
      data: [],
    };
    await publishOrReplaceRunBlock(deps, run, chart, (entry) => entry.kind === "chart");
    await publishOrReplaceRunBlock(
      deps,
      { ...run, id: "run-2" },
      chart,
      (entry) => entry.kind === "chart",
    );
    expect(messages).toHaveLength(2);
    expect(messages.map((message) => message.runId)).toEqual(["run-1", "run-2"]);
  });

  it("refuses writes when the run is cancelled or its lease was superseded", async () => {
    const cancelled = setupThreadStore({ runStatus: "cancelled" });
    await expect(
      publishOrReplaceRunBlock(
        cancelled.deps,
        run,
        { kind: "chart", name: "a.png", spec: {}, data: [] },
        () => true,
      ),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);
    expect(cancelled.messages).toHaveLength(0);

    const staleLease = setupThreadStore({ leaseFence: 2 });
    await expect(
      publishOrReplaceRunBlock(
        staleLease.deps,
        run,
        { kind: "chart", name: "a.png", spec: {}, data: [] },
        () => true,
      ),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);
    expect(staleLease.messages).toHaveLength(0);
  });

  it("does not post or query Postgres on background runs", async () => {
    const { deps, tx } = setupThreadStore();
    const result = await publishOrReplaceRunBlock(
      deps,
      { ...run, trigger: "tickets" },
      { kind: "chart", name: "a.png", spec: {}, data: [] },
      () => true,
    );
    expect(result).toBeNull();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("redactBlocks", () => {
  it("hides a secret split across two text blocks", () => {
    const blocks: MessageBlock[] = [
      { kind: "text", text: "The token is hunter" },
      { kind: "steps", steps: [{ label: "Read a file", count: 1 }] },
      { kind: "text", text: " abcxyz saved." },
    ];
    expect(redactBlocks(blocks, ["hunter abcxyz"])).toEqual([
      { kind: "text", text: "The token is [redacted]" },
      blocks[1],
      { kind: "text", text: " saved." },
    ]);
  });

  it("hides a secret split by the blank line a new turn starts with", () => {
    const blocks: MessageBlock[] = [
      { kind: "text", text: "The token is hunter" },
      { kind: "steps", steps: [{ label: "Read a file", count: 1 }] },
      { kind: "text", text: "\n\nabcxyz saved." },
    ];
    expect(redactBlocks(blocks, ["hunterabcxyz"])).toEqual([
      { kind: "text", text: "The token is [redacted]" },
      blocks[1],
      { kind: "text", text: " saved." },
    ]);
  });

  it("still matches a blank line the model wrote inside a secret", () => {
    const blocks: MessageBlock[] = [
      { kind: "text", text: "The token is hunter" },
      { kind: "steps", steps: [{ label: "Read a file", count: 1 }] },
      { kind: "text", text: "\n\nabcxyz saved." },
    ];
    expect(redactBlocks(blocks, ["hunter\n\nabcxyz"])).toEqual([
      { kind: "text", text: "The token is [redacted]" },
      blocks[1],
      { kind: "text", text: " saved." },
    ]);
  });

  it("hides a split value when multiple turns were assembled into one text block", () => {
    expect(
      redactBlocks([{ kind: "text", text: "Use hunt\n\ner\n\nabc now." }], ["hunterabc"]),
    ).toEqual([{ kind: "text", text: "Use [redacted] now." }]);
  });

  it("redacts a secret inside one text block as before", () => {
    expect(redactBlocks([{ kind: "text", text: "Use hunter now." }], ["hunter"])).toEqual([
      { kind: "text", text: "Use [redacted] now." },
    ]);
  });
});
