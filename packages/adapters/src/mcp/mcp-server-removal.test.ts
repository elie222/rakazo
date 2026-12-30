import type * as db from "@rakazo/db";
import type { Prisma } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { removeMcpServersInTransaction } from "./mcp-server-removal.js";

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof db>()),
  appendEventInTransaction: vi.fn(async () => ({ seq: 7 })),
}));

describe("removeMcpServersInTransaction", () => {
  it("dismisses the server's cards, then deletes it and its credential", async () => {
    const blocks = [
      { kind: "mcp_approval", name: "A", serverId: "srv-a", status: "connected" },
      { kind: "mcp_approval", name: "Open", serverId: "srv-a", status: "pending" },
      { kind: "mcp_approval", name: "C", serverId: "srv-a", status: "dismissed" },
    ];
    const rows = [
      {
        id: "card-message",
        botId: null,
        threadId: "group-thread",
        thread: { botId: "bot" },
        blocks,
      },
    ];
    const tx = {
      $executeRaw: vi.fn(),
      $queryRaw: vi.fn(async (sql: TemplateStringsArray) =>
        sql[0]?.includes("SELECT m.id") ? [{ id: "card-message", threadId: "group-thread" }] : [],
      ),
      message: {
        findMany: vi.fn().mockResolvedValue(rows),
        update: vi.fn(),
      },
      mcpServer: { findMany: vi.fn().mockResolvedValue([{ id: "srv-a" }]), delete: vi.fn() },
      secret: { deleteMany: vi.fn() },
    };
    const seqs = await removeMcpServersInTransaction(
      tx as unknown as Prisma.TransactionClient,
      { spaceId: "space", userId: "user" },
      [{ id: "srv-a", secretId: "sec-a" }],
    );
    expect(seqs).toEqual([{ threadId: "group-thread", seq: 7 }]);
    expect(tx.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ thread: { spaceId: "space" } }) }),
    );
    expect(tx.message.update).toHaveBeenCalledTimes(1);
    expect(tx.message.update).toHaveBeenCalledWith({
      where: { id: "card-message" },
      data: {
        blocks: [
          { ...blocks[0], status: "dismissed" },
          { ...blocks[1], status: "dismissed" },
          blocks[2],
        ],
      },
    });
    expect(tx.mcpServer.delete).toHaveBeenCalledWith({ where: { id: "srv-a" } });
    expect(tx.secret.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "sec-a" }),
    });
  });
});
