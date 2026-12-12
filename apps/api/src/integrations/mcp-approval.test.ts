import type * as db from "@rakazo/db";
import { personalOrOrganizationItemIn } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  queueMcpConnectedRun,
  resolveMcpApprovalCards,
  revertConnectedMcpApprovals,
} from "./mcp-approval.js";

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof db>()),
  appendEventInTransaction: vi.fn(async () => ({ seq: 1 })),
}));

type MessageQuery = {
  where: { threadId: { in: string[] }; blocks?: { array_contains?: unknown } };
};

function fixture(blocks: unknown[]) {
  const tx = {
    run: { findMany: vi.fn(async (): Promise<{ id: string; threadId: string }[]> => []) },
    message: {
      findMany: vi.fn(
        async (_query: MessageQuery): Promise<unknown[]> => [
          { id: "card-message", threadId: "group-thread", botId: "bot", blocks },
        ],
      ),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const deps = {
    prisma: {
      bot: { findFirst: vi.fn(async () => ({ id: "bot", thread: { id: "main-thread" } })) },
      thread: { findMany: vi.fn(async () => [{ id: "group-thread" }]) },
      mcpServer: { findFirst: vi.fn(async () => ({ id: "srv-a" })) },
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(tx)),
    },
    events: { notify: vi.fn() },
  } as unknown as Parameters<typeof resolveMcpApprovalCards>[0];
  const actor = {
    userId: "user",
    spaceId: "space",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  };
  return { deps, actor, tx };
}

describe("resolveMcpApprovalCards", () => {
  it("flips pending and pre-upgrade cards for the matching server", async () => {
    const blocks = [
      { kind: "text", text: "before" },
      { kind: "mcp_approval", name: "A", serverId: "srv-a", status: "pending" },
      { kind: "mcp_approval", name: "Legacy", serverId: "srv-a" },
      { kind: "mcp_approval", name: "B", serverId: "srv-b", status: "pending" },
      { kind: "mcp_approval", name: "C", serverId: "srv-a", status: "dismissed" },
    ];
    const { deps, actor, tx } = fixture(blocks);
    await resolveMcpApprovalCards(deps, actor, {
      botId: "bot",
      serverId: "srv-a",
      status: "connected",
      threadId: "group-thread",
    });
    expect(tx.message.updateMany).toHaveBeenCalledWith({
      where: { id: "card-message" },
      data: {
        blocks: [
          blocks[0],
          { ...blocks[1], status: "connected" },
          { ...blocks[2], status: "connected" },
          blocks[3],
          blocks[4],
        ],
      },
    });
  });

  it("scans the requested chat when a threadId is given", async () => {
    const blocks = [{ kind: "mcp_approval", name: "A", serverId: "srv-a", status: "pending" }];
    const { deps, actor, tx } = fixture(blocks);
    await resolveMcpApprovalCards(deps, actor, {
      botId: "bot",
      serverId: "srv-a",
      status: "dismissed",
      threadId: "group-thread",
    });
    expect(deps.prisma.thread.findMany).toHaveBeenCalledWith({
      where: {
        id: "group-thread",
        spaceId: "space",
        OR: [
          { botId: "bot" },
          { memberBotId: "bot", memberUserId: "user" },
          { group: { members: { some: { botId: "bot" } } } },
        ],
      },
      select: { id: true, botId: true },
    });
    expect(tx.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 101,
        where: {
          threadId: { in: ["group-thread"] },
          blocks: { array_contains: [{ kind: "mcp_approval" }] },
        },
      }),
    );
    expect(tx.message.updateMany).toHaveBeenCalledWith({
      where: { id: "card-message" },
      data: { blocks: [{ ...blocks[0], status: "dismissed" }] },
    });
  });

  it("falls back to owner scope for chats the bot was removed from", async () => {
    const blocks = [{ kind: "mcp_approval", name: "A", serverId: "srv-a", status: "pending" }];
    const { deps, actor, tx } = fixture(blocks);
    deps.prisma.thread.findMany = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "group-thread" }]);
    await resolveMcpApprovalCards(deps, actor, {
      botId: "bot",
      serverId: "srv-a",
      status: "connected",
      threadId: "group-thread",
    });
    expect(deps.prisma.thread.findMany).toHaveBeenCalledTimes(2);
    expect(deps.prisma.thread.findMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: "group-thread",
        spaceId: "space",
        groupId: { not: null },
      },
      select: { id: true, botId: true },
    });
    expect(deps.prisma.bot.findFirst).toHaveBeenCalled();
    expect(tx.message.updateMany).toHaveBeenCalledWith({
      where: { id: "card-message" },
      data: { blocks: [{ ...blocks[0], status: "connected" }] },
    });
  });

  it("leaves untouched messages alone when nothing matches", async () => {
    const blocks = [{ kind: "mcp_approval", name: "B", serverId: "srv-b", status: "pending" }];
    const { deps, actor, tx } = fixture(blocks);
    await resolveMcpApprovalCards(deps, actor, {
      botId: "bot",
      serverId: "srv-a",
      status: "connected",
    });
    expect(tx.message.updateMany).not.toHaveBeenCalled();
  });

  it("writes the assignment in the same transaction when a card connects", async () => {
    const blocks = [{ kind: "mcp_approval", name: "A", serverId: "srv-a", status: "pending" }];
    const { deps, actor, tx } = fixture(blocks);
    const effect = vi.fn(async () => "saved");
    await expect(
      resolveMcpApprovalCards(
        deps,
        actor,
        { botId: "bot", serverId: "srv-a", status: "connected" },
        effect,
      ),
    ).resolves.toBe("saved");
    expect(effect).toHaveBeenCalledWith(tx, { assign: true, resolved: true });
    expect(tx.message.updateMany).toHaveBeenCalledWith({
      where: { id: "card-message" },
      data: { blocks: [{ ...blocks[0], status: "connected" }] },
    });
  });

  it("does not assign when a dismissed card already won", async () => {
    const blocks = [{ kind: "mcp_approval", name: "A", serverId: "srv-a", status: "dismissed" }];
    const { deps, actor, tx } = fixture(blocks);
    const effect = vi.fn(async () => "saved");
    await resolveMcpApprovalCards(
      deps,
      actor,
      { botId: "bot", serverId: "srv-a", status: "connected", threadId: "group-thread" },
      effect,
    );
    expect(effect).toHaveBeenCalledWith(tx, { assign: false, resolved: false });
    expect(tx.message.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a dismissal without a thread when only another member has an open card", async () => {
    const blocks = [{ kind: "mcp_approval", name: "A", serverId: "srv-a", status: "pending" }];
    const { deps, actor, tx } = fixture(blocks);
    tx.message.findMany.mockResolvedValue([
      { id: "card", threadId: "group-thread", botId: "bot", runId: "run", blocks },
    ]);
    tx.run.findMany.mockResolvedValue([{ id: "run", threadId: "group-thread" }]);
    await expect(
      resolveMcpApprovalCards(deps, actor, {
        botId: "bot",
        serverId: "srv-a",
        status: "dismissed",
      }),
    ).rejects.toThrow("Only the person who asked can answer this card.");
    expect(tx.message.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a legacy approval when a teammate's card message lost a block", async () => {
    const blocks = [{ kind: "mcp_approval", serverId: "other-server" }, null];
    const { deps, actor, tx } = fixture(blocks);
    tx.message.findMany.mockResolvedValue([
      { id: "card", threadId: "group-thread", botId: "bot", runId: "run", blocks },
    ]);
    tx.run.findMany.mockResolvedValue([{ id: "run", threadId: "group-thread" }]);
    const assign = vi.fn();
    await expect(
      resolveMcpApprovalCards(
        deps,
        actor,
        {
          botId: "bot",
          serverId: "srv-a",
          threadId: "group-thread",
          status: "connected",
        },
        assign,
      ),
    ).rejects.toThrow("Only the person who asked can answer this card.");
    expect(assign).not.toHaveBeenCalled();
  });

  it("still assigns from settings after a card was dismissed", async () => {
    const blocks = [{ kind: "mcp_approval", name: "A", serverId: "srv-a", status: "dismissed" }];
    const { deps, actor, tx } = fixture(blocks);
    const effect = vi.fn(async () => "saved");
    await expect(
      resolveMcpApprovalCards(
        deps,
        actor,
        { botId: "bot", serverId: "srv-a", status: "connected" },
        effect,
      ),
    ).resolves.toBe("saved");
    expect(effect).toHaveBeenCalledWith(tx, { assign: true, resolved: true });
    expect(tx.message.updateMany).toHaveBeenCalledWith({
      where: { id: "card-message" },
      data: { blocks: [{ ...blocks[0], status: "connected" }] },
    });
  });

  it("returns a connected card to pending when the assignment is removed", async () => {
    const blocks = [
      { kind: "mcp_approval", name: "A", serverId: "srv-a", status: "connected" },
      { kind: "mcp_approval", name: "B", serverId: "srv-b", status: "connected" },
      { kind: "mcp_approval", name: "C", serverId: "srv-a", status: "dismissed" },
    ];
    const { deps, actor, tx } = fixture(blocks);
    await revertConnectedMcpApprovals(deps, actor, {
      botId: "bot",
      serverId: "srv-a",
      status: "pending",
    });
    expect(deps.prisma.thread.findMany).toHaveBeenCalledWith({
      where: {
        spaceId: "space",
        OR: [
          { botId: "bot" },
          { memberBotId: "bot", memberUserId: "user" },
          { groupId: { not: null }, messages: { some: { botId: "bot" } } },
        ],
      },
      select: { id: true, botId: true },
      orderBy: { id: "asc" },
    });
    expect(tx.message.updateMany).toHaveBeenCalledWith({
      where: { id: "card-message" },
      data: {
        blocks: [{ ...blocks[0], status: "pending" }, blocks[1], blocks[2]],
      },
    });
  });

  it("batches chat reads and repaints in thread order, skipping other members' cards", async () => {
    const blocks = [{ kind: "mcp_approval", name: "A", serverId: "srv-a", status: "connected" }];
    const { deps, actor, tx } = fixture(blocks);
    const threads = Array.from({ length: 101 }, (_, i) => ({ id: String(i), botId: "bot" }));
    deps.prisma.thread.findMany = vi.fn().mockResolvedValue(threads);
    const card = (threadId: string, id: string) => ({
      id,
      threadId,
      botId: "bot",
      runId: id,
      blocks,
    });
    const cards = [
      card("0", "new"),
      card("0", "theirs"),
      card("0", "old"),
      card("1", "second"),
      card("100", "last"),
    ];
    tx.message.findMany.mockImplementation(async ({ where }) =>
      cards.filter(({ threadId }) => where.threadId.in.includes(threadId)),
    );
    tx.run.findMany.mockResolvedValueOnce([{ id: "theirs", threadId: "0" }]);
    const events = await revertConnectedMcpApprovals(deps, actor, {
      botId: "bot",
      serverId: "srv-a",
      status: "pending",
    });
    expect(tx.message.findMany).toHaveBeenCalledTimes(2);
    expect(tx.run.findMany).toHaveBeenCalledTimes(2);
    expect(tx.message.updateMany.mock.calls.map(([query]) => query.where.id)).toEqual([
      "new",
      "old",
      "second",
      "last",
    ]);
    expect(events.map((event) => event.threadId)).toEqual(["0", "0", "1", "100"]);
  });

  it("skips owner reads across pages of unrelated approvals in a long chat", async () => {
    const blocks = [{ kind: "mcp_approval", name: "B", serverId: "srv-b", status: "connected" }];
    const { deps, actor, tx } = fixture(blocks);
    const cards = Array.from({ length: 101 }, (_, index) => ({
      id: String(index),
      threadId: "group-thread",
      botId: "bot",
      runId: String(index),
      blocks,
      createdAt: new Date(2026, 0, 1, 0, 0, 101 - index),
    }));
    tx.message.findMany
      .mockResolvedValueOnce(cards.slice())
      .mockResolvedValueOnce(cards.slice(100));
    await revertConnectedMcpApprovals(deps, actor, {
      botId: "bot",
      serverId: "srv-a",
      status: "pending",
    });
    expect(tx.message.findMany).toHaveBeenCalledTimes(2);
    expect(tx.run.findMany).not.toHaveBeenCalled();
    expect(tx.message.updateMany).not.toHaveBeenCalled();
  });

  it("does not reset another bot's card in a shared group", async () => {
    const blocks = [{ kind: "mcp_approval", name: "A", serverId: "srv-a", status: "connected" }];
    const { deps, actor, tx } = fixture(blocks);
    tx.message.findMany.mockResolvedValue([
      { id: "card-message", threadId: "group-thread", botId: "other-bot", blocks },
    ]);
    await revertConnectedMcpApprovals(deps, actor, {
      botId: "bot",
      serverId: "srv-a",
      status: "pending",
    });
    expect(tx.message.updateMany).not.toHaveBeenCalled();
  });

  it("does not repaint another bot's direct chat when the bot has left", async () => {
    const blocks = [{ kind: "mcp_approval", name: "A", serverId: "srv-a", status: "pending" }];
    const { deps, actor, tx } = fixture(blocks);
    vi.mocked(deps.prisma.thread.findMany).mockResolvedValue([]);
    vi.mocked(deps.prisma.bot.findFirst).mockResolvedValue(null);
    await resolveMcpApprovalCards(deps, actor, {
      botId: "bot",
      serverId: "srv-a",
      status: "dismissed",
      threadId: "other-thread",
    });
    expect(tx.message.updateMany).not.toHaveBeenCalled();
  });

  it("leaves a card for another member's server to that member", async () => {
    const blocks = [{ kind: "mcp_approval", name: "A", serverId: "srv-a", status: "pending" }];
    const { deps, actor, tx } = fixture(blocks);
    deps.prisma.mcpServer.findFirst = vi.fn(async () => null) as never;
    await resolveMcpApprovalCards(deps, actor, {
      botId: "bot",
      serverId: "srv-a",
      status: "dismissed",
      threadId: "group-thread",
    });
    expect(deps.prisma.mcpServer.findFirst).toHaveBeenCalledWith({
      where: { id: "srv-a", ...personalOrOrganizationItemIn(actor) },
      select: { id: true },
    });
    expect(deps.prisma.thread.findMany).not.toHaveBeenCalled();
    expect(tx.message.updateMany).not.toHaveBeenCalled();
  });
});

describe("queueMcpConnectedRun", () => {
  const actor = {
    userId: "user",
    spaceId: "space",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  };
  const input = { botId: "bot", serverId: "srv-a", threadId: "thread" };

  function connectedFixture(state: { thread?: boolean; busy?: boolean; archived?: boolean } = {}) {
    const tx = {
      bot: { findFirst: vi.fn(async () => (state.archived ? null : { id: "bot" })) },
      thread: { findFirst: vi.fn(async () => (state.thread === false ? null : { id: "thread" })) },
      run: {
        findFirst: vi.fn(async () => (state.busy ? { id: "active" } : null)),
        create: vi.fn(async () => ({ id: "run" })),
      },
      mcpServer: { findFirst: vi.fn(async () => ({ name: "Axiom" })) },
      task: { create: vi.fn(async () => ({ id: "task" })) },
    };
    return tx as typeof tx & Parameters<typeof queueMcpConnectedRun>[0];
  }

  it("queues a turn for the bot in the card's chat", async () => {
    const tx = connectedFixture();
    await expect(queueMcpConnectedRun(tx, actor, input)).resolves.toBe("run");
    expect(tx.task.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        botId: "bot",
        threadId: "thread",
        prompt: expect.stringContaining('"Axiom"'),
      }),
    });
    expect(tx.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ taskId: "task", trigger: "user", status: "queued" }),
      select: { id: true },
    });
  });

  it("does not queue while the bot is still busy in that chat", async () => {
    const tx = connectedFixture({ busy: true });
    await expect(queueMcpConnectedRun(tx, actor, input)).resolves.toBeNull();
    expect(tx.run.create).not.toHaveBeenCalled();
  });

  it("does not restart an archived bot", async () => {
    const tx = connectedFixture({ archived: true });
    await expect(queueMcpConnectedRun(tx, actor, input)).resolves.toBeNull();
    expect(tx.bot.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "bot", archivedAt: null }),
      select: { id: true },
    });
    expect(tx.task.create).not.toHaveBeenCalled();
  });

  it("does not queue in a chat the bot is not part of", async () => {
    const tx = connectedFixture({ thread: false });
    await expect(queueMcpConnectedRun(tx, actor, input)).resolves.toBeNull();
    expect(tx.task.create).not.toHaveBeenCalled();
  });
});
