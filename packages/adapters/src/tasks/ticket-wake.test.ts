import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { wakeTicketAssignee } from "./ticket-wake.js";

it("runs shared board assignments on the shared thread even for a private bot", async () => {
  const bot = {
    id: "bot-1",
    userId: "owner",
    conversationMode: "private",
    thread: { id: "shared-thread" },
  };
  const tx = {
    ticket: {
      findFirst: async () => ({ status: "todo", number: 1, board: { ticketPrefix: "T" } }),
    },
    bot: { findFirst: async () => bot },
    user: { findUnique: async () => ({ labs: ["board"] }) },
    task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
    run: { create: vi.fn().mockResolvedValue({ id: "run-1" }) },
  };
  const prisma = {
    $transaction: (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
  } as unknown as PrismaClient;

  await wakeTicketAssignee(
    { prisma, jobs: { enqueue: vi.fn() } as never },
    { spaceId: "space-1", ticketId: "ticket-1", botId: bot.id },
  );

  expect(tx.task.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ threadId: bot.thread.id }),
  });
  expect(tx.run.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ threadId: bot.thread.id, taskId: "task-1" }),
  });
});
