import type { BackgroundJob, NotificationMessage } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { holdChatPush, sendHeldChatPush } from "./chat-push.js";

const reply = {
  kind: "completion",
  title: "Scout finished",
  body: "The report is ready.",
  botId: "bot-1",
  threadId: "thread-1",
  messageId: "msg-1",
  alertPublishedAt: Promise.resolve(new Date("2026-12-17T10:00:00.000Z")),
} satisfies NotificationMessage;

/** Holds the reply for Bea, then runs the held push with her chat read up to `lastReadSeq`. */
async function heldPush(read: { lastReadSeq: number } | null, message = { seq: 4 }) {
  const enqueue = vi.fn(async (_job: BackgroundJob) => undefined);
  const prisma = {
    message: { findFirst: async () => message },
    threadRead: { findUnique: async () => read },
  } as unknown as PrismaClient;
  await holdChatPush({ prisma, jobs: { enqueue } }, reply, {
    spaceId: "space-1",
    userId: "user-2",
  });
  const job = enqueue.mock.calls[0]![0];
  if (job.name !== "push.chat") throw new Error(`unexpected job ${job.name}`);
  const send = vi.fn(async () => undefined);
  await sendHeldChatPush({ prisma, notifications: { send } as never }, job.payload);
  return { job, send };
}

describe("held chat pushes", () => {
  it("one per chat and person, so a newer reply replaces the one still waiting", async () => {
    const { job } = await heldPush(null);
    expect(job.replaceKey).toBe("push.chat:thread-1:user-2");
    expect(job.availableAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("sends the reply when it is still unread", async () => {
    const { send } = await heldPush({ lastReadSeq: 3 });
    expect(send).toHaveBeenCalledOnce();
    const [notice, context] = send.mock.calls[0] as unknown as [
      NotificationMessage,
      { userId: string },
    ];
    expect(notice).toMatchObject({ title: "Scout finished", messageId: "msg-1" });
    await expect(notice.alertPublishedAt).resolves.toEqual(new Date("2026-12-17T10:00:00.000Z"));
    expect(context.userId).toBe("user-2");
  });

  it("drops it once the chat was read past it elsewhere, or cleared", async () => {
    expect((await heldPush({ lastReadSeq: 4 })).send).not.toHaveBeenCalled();
    expect((await heldPush({ lastReadSeq: 3 }, null as never)).send).not.toHaveBeenCalled();
  });
});
