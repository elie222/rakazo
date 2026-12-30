import type { Actor } from "@rakazo/contracts";
import { meetingTranscriptMessage } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { sendThreadMessage } from "./thread-dispatch.js";
import type { ThreadTarget } from "./thread-target.js";

const actor = { spaceId: "space-1", userId: "user-1" } as Actor;
const source = { app: "Mail", role: "message", label: "Invoice from Acme" } as const;

function deps(thread: { memberUserId: string | null }) {
  const tx = {
    space: { findUnique: vi.fn(async () => null) },
    user: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn(async () => null) },
    spaceMember: {
      findUnique: vi.fn().mockResolvedValue({ userId: actor.userId }),
      count: vi.fn().mockResolvedValue(2),
    },
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn().mockResolvedValue([{ id: "space-1" }]),
    thread: {
      findUnique: vi.fn(async () => thread),
      update: vi.fn(async ({ data }: { data: { nextMessageSeq?: unknown } }) =>
        data.nextMessageSeq ? { nextMessageSeq: 2, spaceId: "space-1" } : { nextEventSeq: 3 },
      ),
    },
    message: {
      create: vi.fn(async ({ data }: { data: { blocks: unknown } }) => ({
        id: "msg-1",
        threadId: "thread-1",
        seq: 1,
        role: "user",
        blocks: data.blocks,
        botId: null,
        replyToMessageId: null,
        runId: null,
        createdAt: new Date(),
      })),
      findFirst: vi.fn(async () => null),
      update: vi.fn(),
    },
    run: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "run-1",
          taskId: "task-1",
          status: "running",
          trigger: "created",
          userId: "user-1",
        },
      ]),
      create: vi.fn(),
      findUnique: vi.fn().mockResolvedValue({ status: "running", startedAt: new Date() }),
      updateMany: vi.fn(),
    },
    steeringMessage: { create: vi.fn() },
    event: { create: vi.fn().mockResolvedValue({ seq: 2, threadId: "thread-1" }) },
  };
  const prisma = {
    message: { findUnique: vi.fn().mockResolvedValue(null) },
    $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
  } as unknown as PrismaClient;
  return {
    tx,
    prisma,
    target: {
      kind: "bot",
      botId: "bot-1",
      threadId: "thread-1",
      bot: { computer: null, thread },
    } as unknown as ThreadTarget,
    deps: {
      prisma,
      sandbox: {} as never,
      events: { notify: vi.fn() } as never,
      jobs: { enqueue: vi.fn() } as never,
    },
  };
}

describe("sending what was picked on screen", () => {
  it("refuses a group before anything is written", async () => {
    const { prisma, deps: sendDeps } = deps({ memberUserId: null });
    const group = { kind: "group", groupId: "group-1", threadId: "thread-1" } as ThreadTarget;
    await expect(
      sendThreadMessage(sendDeps, actor, group, { text: "What is this?", pointSources: [source] }),
    ).rejects.toThrow("only be sent to your own chat");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuses, under the thread lock, a bot chat another member also reads", async () => {
    const { tx, target, deps: sendDeps } = deps({ memberUserId: null });
    await expect(
      sendThreadMessage(sendDeps, actor, target, { text: "What is this?", pointSources: [source] }),
    ).rejects.toThrow("only be sent to your own chat");

    expect(tx.message.create).not.toHaveBeenCalled();
  });

  it("saves each pick before the question without treating it as a stop command", async () => {
    const { tx, target, deps: sendDeps } = deps({ memberUserId: actor.userId });
    const cell = { app: "Sheets", role: "cell", label: "B4", text: "1,240" } as const;
    await sendThreadMessage(sendDeps, actor, target, {
      text: "stop",
      clientNonce: "nonce-1",
      pointSources: [source, cell],
    });
    expect(tx.steeringMessage.create).toHaveBeenCalledOnce();
    const blocks = tx.message.create.mock.calls[0]?.[0].data.blocks;
    expect(blocks).toEqual([
      { kind: "point_source", ...source },
      { kind: "point_source", ...cell },
      { kind: "text", text: "stop" },
    ]);
  });
});

describe("sending a meeting transcript", () => {
  it("shows people the recorded words and keeps the saved message wrapped", async () => {
    const { tx, prisma, target, deps: sendDeps } = deps({ memberUserId: null });
    Object.assign(prisma, {
      spaceMember: { findMany: vi.fn(async () => [{ userId: "user-2" }]) },
      thread: {
        findFirst: vi.fn(async () => ({ bot: { id: "bot-1", notifyOnFinish: true } })),
      },
      user: { findUnique: vi.fn(async () => ({ name: "Sam" })) },
      threadRead: { findMany: vi.fn(async () => []) },
    });
    const publishChatAlert = vi.fn(async () => {});
    const speech = "R&D ships on Friday";

    await sendThreadMessage(
      { ...sendDeps, events: { notify: vi.fn(), publishChatAlert } as never },
      actor,
      target,
      { meetingTranscript: speech },
    );

    expect(tx.message.create.mock.calls[0]?.[0].data.blocks).toEqual([
      { kind: "text", text: meetingTranscriptMessage(speech) },
    ]);
    expect(tx.event.create.mock.calls[0]?.[0].data.payload.blocks).toEqual([
      { kind: "text", text: speech },
    ]);
    await vi.waitFor(() =>
      expect(publishChatAlert).toHaveBeenCalledWith(
        "user-2",
        expect.objectContaining({ body: `Sam: ${speech}` }),
      ),
    );
  });
});
