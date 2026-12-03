import {
  TICKET_COMMENT_MAX_LENGTH,
  TICKET_DESCRIPTION_MAX_LENGTH,
  TICKET_TITLE_MAX_LENGTH,
} from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { TOOL_RESULT_TEXT_LIMIT } from "../runtime/pi/pi-runtime-limits.js";
import {
  commentTicket,
  createTicket,
  createTicketWithFieldNames,
  getTicket,
  listBoardTickets,
  updateTicket,
  updateTicketWithFieldNames,
} from "./ticket-tools.js";

const NOW = new Date("2026-01-01T00:00:00.000Z");

function board(overrides: Record<string, unknown> = {}) {
  return {
    id: "board-1",
    spaceId: "ws",
    name: "Personal",
    ticketPrefix: "RAK",
    nextNumber: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function boardSpace(fields: FieldRow[] = []) {
  const row = board();
  return {
    board: {
      findUnique: vi.fn(async () => row),
      createMany: vi.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: vi.fn(async () => row),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...row, ...data })),
    },
    space: { findUnique: vi.fn(async () => ({ name: "Personal" })) },
    ticketField: { findMany: vi.fn(async () => fields) },
  };
}

type FieldRow = ReturnType<typeof fieldRow>;
function fieldRow(name: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `f-${name.toLowerCase()}`,
    boardId: "board-1",
    spaceId: "ws",
    name,
    type: "text",
    required: false,
    choices: [] as string[],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}
const storedValue = (fieldId: string, value: string | number) => ({
  fieldId,
  textValue: typeof value === "string" ? value : null,
  numberValue: typeof value === "number" ? value : null,
  dateValue: null,
});

function ticket(overrides: Record<string, unknown> = {}) {
  return {
    id: "t1",
    boardId: "board-1",
    spaceId: "ws",
    number: 1,
    title: "Ticket",
    description: null,
    status: "todo",
    priority: null,
    assigneeBotId: "bot-1",
    createdByBotId: null,
    createdByUserId: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    archivedAt: null,
    fieldValues: [],
    ...overrides,
  };
}

describe("ticket tools", () => {
  it("lists tickets strictly within the space and board", async () => {
    const findMany = vi.fn(async () => [ticket({ number: 1, status: "doing" })]);
    const prisma = {
      ...boardSpace(),
      ticket: { findMany },
    };

    const result = await listBoardTickets({ prisma } as never, {
      spaceId: "ws",
      status: "doing",
    });

    expect(findMany).toHaveBeenCalledWith({
      where: { spaceId: "ws", boardId: "board-1", archivedAt: null, status: "doing" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 51,
      include: { fieldValues: true },
    });
    expect(result).toEqual({ tickets: [expect.objectContaining({ ref: "RAK-1" })] });
  });

  it("leaves closed tickets out of an unfiltered list and shortens descriptions", async () => {
    const findMany = vi.fn(async () => [ticket({ number: 2, description: "x".repeat(500) })]);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const result = await listBoardTickets({ prisma } as never, {
      spaceId: "ws",
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { spaceId: "ws", boardId: "board-1", archivedAt: null, status: { not: "closed" } },
        take: 51,
      }),
    );
    const listed = (result as { tickets: { description: string }[] }).tickets[0]!;
    expect(listed.description).toHaveLength(200);
    expect(listed.description.endsWith("…")).toBe(true);
  });

  it("does not split an emoji when it shortens a description", async () => {
    const description = `${"x".repeat(198)}😀tail`;
    const findMany = vi.fn(async () => [ticket({ number: 2, description })]);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const result = await listBoardTickets({ prisma, ticketBoardEnabled: true } as never, {
      spaceId: "ws",
    });

    const listed = (result as { tickets: { description: string }[] }).tickets[0]!;
    expect(listed.description).toBe(`${"x".repeat(198)}…`);
  });

  it("can list archived tickets regardless of whether their status is closed", async () => {
    const findMany = vi.fn(async () => [ticket({ status: "closed", archivedAt: NOW })]);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    await expect(
      listBoardTickets({ prisma } as never, { spaceId: "ws", archived: true }),
    ).resolves.toEqual({
      tickets: [expect.objectContaining({ status: "closed", archivedAt: NOW.toISOString() })],
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { spaceId: "ws", boardId: "board-1", archivedAt: { not: null } },
      }),
    );
  });

  it("pages older tickets with a cursor and rejects a bad one", async () => {
    const rows = Array.from({ length: 51 }, (_, index) =>
      ticket({
        id: `t${String(index).padStart(2, "0")}`,
        number: index + 1,
        createdAt: new Date(NOW.getTime() - index * 1000),
      }),
    );
    const findMany = vi.fn(async (_query: unknown) => rows);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const first = await listBoardTickets({ prisma } as never, {
      spaceId: "ws",
    });
    expect(first).toEqual({
      tickets: expect.any(Array),
      nextCursor: expect.any(String),
    });
    const page = first as { tickets: { id: string }[]; nextCursor: string };
    expect(page.tickets).toHaveLength(50);
    expect(page.tickets[49]?.id).toBe("t49");

    await listBoardTickets({ prisma } as never, {
      spaceId: "ws",
      cursor: page.nextCursor,
    });
    expect(findMany.mock.calls[1]?.[0]).toEqual({
      where: {
        spaceId: "ws",
        boardId: "board-1",
        archivedAt: null,
        status: { not: "closed" },
        OR: [
          { createdAt: { lt: rows[49]!.createdAt } },
          { createdAt: rows[49]!.createdAt, id: { lt: "t49" } },
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 51,
      include: { fieldValues: true },
    });

    const invalid = await listBoardTickets({ prisma } as never, {
      spaceId: "ws",
      cursor: "not-a-cursor",
    });
    expect(invalid).toEqual({ error: "cursor is invalid." });
  });

  it("returns compact rows for scanning and omits board, space, and creator detail fields", async () => {
    const findMany = vi.fn(async () => [
      ticket({
        id: "t1",
        number: 1,
        title: "Ship release",
        description: "Short note",
        priority: "high",
        createdByBotId: "bot-creator",
        createdByUserId: "user-1",
        completedAt: NOW,
      }),
    ]);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const result = await listBoardTickets({ prisma } as never, { spaceId: "ws" });

    expect(result).toEqual({
      tickets: [
        {
          id: "t1",
          ref: "RAK-1",
          title: "Ship release",
          description: "Short note",
          status: "todo",
          priority: "high",
          assigneeBotId: "bot-1",
          updatedAt: NOW.toISOString(),
        },
      ],
    });
  });

  it("keeps every page within the tool result limit and walks all tickets via nextCursor", async () => {
    const allRows = Array.from({ length: 60 }, (_, index) =>
      ticket({
        id: `cma_ticket_${String(index).padStart(14, "0")}`,
        boardId: "cma_board_000000000000001",
        spaceId: "cma_space_000000000000001",
        number: index + 1,
        title: `Ticket ${index + 1}: ${'"'.repeat(40)}`,
        description: `${'"'.repeat(180)} detail ${index + 1}`,
        assigneeBotId: "cma_bot_00000000000000001",
        createdByBotId: "cma_bot_00000000000000002",
        createdByUserId: "cma_user_0000000000000001",
        createdAt: new Date(NOW.getTime() - index * 1000),
        updatedAt: new Date(NOW.getTime() - index * 1000),
      }),
    );
    const findMany = vi.fn(
      async (query: {
        where: { OR?: [{ createdAt: { lt: Date } }, { createdAt: Date; id: { lt: string } }] };
        take: number;
      }) => {
        const filtered = query.where.OR
          ? allRows.filter((row) => {
              const cursorTime = query.where.OR![0].createdAt.lt.getTime();
              const cursorId = query.where.OR![1].id.lt;
              return (
                row.createdAt.getTime() < cursorTime ||
                (row.createdAt.getTime() === cursorTime && row.id < cursorId)
              );
            })
          : allRows;
        return filtered.slice(0, query.take);
      },
    );
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const seenIds: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = (await listBoardTickets({ prisma } as never, {
        spaceId: "ws",
        cursor,
      })) as { tickets: { id: string }[]; nextCursor?: string };
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT);
      expect(page.tickets.length).toBeGreaterThan(0);
      seenIds.push(...page.tickets.map((item) => item.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages <= 20);

    expect(cursor).toBeUndefined();
    expect(pages).toBeGreaterThan(2);
    expect(seenIds).toEqual(allRows.map((row) => row.id));
  });

  it("shortens oversized legacy titles without splitting emojis so pages stay within budget", async () => {
    const oversizedTitle = `${"x".repeat(TICKET_TITLE_MAX_LENGTH - 2)}😀tail`;
    const findMany = vi.fn(async () => [
      ticket({ id: "t1", number: 1, title: oversizedTitle }),
      ticket({ id: "t2", number: 2, title: "Next", createdAt: new Date(NOW.getTime() - 1000) }),
    ]);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const result = (await listBoardTickets({ prisma } as never, { spaceId: "ws" })) as {
      tickets: { title: string }[];
    };

    expect(JSON.stringify(result).length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT);
    expect(result.tickets[0]?.title).toBe(`${"x".repeat(TICKET_TITLE_MAX_LENGTH - 2)}…`);
    expect(result.tickets).toHaveLength(2);
  });

  it("falls back to ticket id as ref when an imported board prefix exceeds the tool result limit", async () => {
    const oversizedBoard = board({ ticketPrefix: "A".repeat(TOOL_RESULT_TEXT_LIMIT) });
    const rows = Array.from({ length: 52 }, (_, index) =>
      ticket({
        id: `t${String(index).padStart(2, "0")}`,
        number: index + 1,
        title: `Ticket ${index + 1}`,
        createdAt: new Date(NOW.getTime() - index * 1000),
      }),
    );
    const prisma = {
      ...boardSpace(),
      board: {
        ...boardSpace().board,
        findUnique: vi.fn(async () => oversizedBoard),
      },
      ticket: { findMany: vi.fn(async () => rows.slice(0, 51)) },
    };

    const result = (await listBoardTickets({ prisma } as never, { spaceId: "ws" })) as {
      tickets: { id: string; ref: string }[];
      nextCursor?: string;
    };

    expect(JSON.stringify(result).length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT);
    expect(result.tickets).toHaveLength(50);
    expect(result.tickets[0]).toMatchObject({ id: "t00", ref: "t00" });
    expect(result.tickets[49]).toMatchObject({ id: "t49", ref: "t49" });
    expect(result.nextCursor).toEqual(expect.any(String));
  });
});

function mutationDeps(initial = ticket(), fields: FieldRow[] = []) {
  let current = initial;
  const changes = vi.fn(async (_change: { wakeAssignee: boolean }) => {});
  const tx = {
    board: { update: vi.fn(async () => ({ nextNumber: 2 })) },
    ticketField: { findMany: vi.fn(async () => fields) },
    ticketFieldValue: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async (_args: { data: Record<string, unknown>[] }) => ({ count: 0 })),
    },
    ticket: {
      findFirst: vi.fn(async () => current),
      create: vi.fn(
        async ({
          data: { fieldValues, ...data },
        }: {
          data: { fieldValues: { createMany: { data: unknown[] } } } & Record<string, unknown>;
        }) => {
          current = ticket({ ...data, fieldValues: fieldValues.createMany.data });
          return current;
        },
      ),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        current = { ...current, ...data };
        return current;
      }),
    },
    ticketComment: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "comment-1",
        createdAt: NOW,
        updatedAt: NOW,
        authorBot: { name: "Planner" },
        authorUser: null,
        ...data,
      })),
    },
    $queryRaw: vi.fn(async () => []),
  };
  const prisma = {
    ...boardSpace(fields),
    bot: { findFirst: vi.fn(async () => ({ id: "bot-2" })) },
    ticket: tx.ticket,
    ticketComment: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  return {
    deps: { prisma, onTicketChange: changes } as never,
    prisma,
    tx,
    changes,
  };
}

describe("ticket mutations", () => {
  it("archives and restores a ticket without changing its status or reference", async () => {
    const { deps } = mutationDeps();
    const input = { spaceId: "ws", userId: "user-1", id: "t1" };
    const archived = await updateTicket(deps, { ...input, archived: true });
    expect(archived).toHaveProperty("ticket.archivedAt", expect.any(String));
    await expect(updateTicket(deps, { ...input, archived: false })).resolves.toEqual({
      ticket: expect.objectContaining({ ref: "RAK-1", status: "todo", archivedAt: null }),
    });
  });

  it("wakes the existing assignee once when an archived ticket is restored", async () => {
    const { deps, changes } = mutationDeps(ticket({ archivedAt: NOW }));
    const restore = { spaceId: "ws", userId: "user-1", id: "t1", archived: false };

    await updateTicket(deps, restore);
    await updateTicket(deps, restore);

    expect(changes).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ assigneeBotId: "bot-1", wakeAssignee: true }),
    );
    expect(changes).toHaveBeenNthCalledWith(2, expect.objectContaining({ wakeAssignee: false }));
  });

  it("restores another member's archived ticket without waking that member's bot", async () => {
    const s = mutationDeps(ticket({ archivedAt: NOW }));
    s.prisma.bot.findFirst.mockResolvedValue(null as never);

    await expect(
      updateTicket(s.deps, { spaceId: "ws", userId: "user-2", id: "t1", archived: false }),
    ).resolves.toEqual({ ticket: expect.objectContaining({ archivedAt: null }) });

    expect(s.prisma.bot.findFirst).toHaveBeenCalledWith({
      where: { id: "bot-1", spaceId: "ws", userId: "user-2", archivedAt: null },
      select: { id: true },
    });
    expect(s.changes).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeBotId: "bot-1", wakeAssignee: false }),
    );
  });

  it.each([
    ["create", "title", TICKET_TITLE_MAX_LENGTH],
    ["create", "description", TICKET_DESCRIPTION_MAX_LENGTH],
    ["update", "title", TICKET_TITLE_MAX_LENGTH],
    ["update", "description", TICKET_DESCRIPTION_MAX_LENGTH],
    ["comment", "body", TICKET_COMMENT_MAX_LENGTH],
  ] as const)(
    "explains an oversized %s %s before database access",
    async (operation, field, limit) => {
      const s = mutationDeps();
      const value = "x".repeat(limit + 1);
      const input = { spaceId: "ws", userId: "user-1", botId: "bot-1", id: "t1" };
      const result =
        operation === "create"
          ? await createTicket(s.deps, { ...input, title: "Ship", [field]: value })
          : operation === "update"
            ? await updateTicket(s.deps, { ...input, [field]: value })
            : await commentTicket(s.deps, { ...input, body: value });

      expect(result).toHaveProperty("error", expect.stringContaining(field));
      expect(result).toHaveProperty("error", expect.stringContaining(String(limit)));
      expect(result).toHaveProperty("error", expect.not.stringContaining(value));
      expect(s.prisma.board.findUnique).not.toHaveBeenCalled();
      expect(s.prisma.bot.findFirst).not.toHaveBeenCalled();
      expect(s.prisma.$transaction).not.toHaveBeenCalled();
      expect(s.changes).not.toHaveBeenCalled();
    },
  );

  it("preserves complete values at the existing length limits", async () => {
    const s = mutationDeps();
    const title = "x".repeat(TICKET_TITLE_MAX_LENGTH);
    const description = "x".repeat(TICKET_DESCRIPTION_MAX_LENGTH);
    const body = "x".repeat(TICKET_COMMENT_MAX_LENGTH);
    const input = { spaceId: "ws", userId: "user-1", botId: "bot-1", id: "t1" };

    await expect(
      createTicket(s.deps, { ...input, title: ` ${title} `, description }),
    ).resolves.toHaveProperty("ticket.title", title);
    expect(s.tx.ticket.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ title, description }) }),
    );
    await expect(
      updateTicket(s.deps, { ...input, title: ` ${title} `, description }),
    ).resolves.toHaveProperty("ticket.description", description);
    expect(s.tx.ticket.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ title, description }) }),
    );
    await expect(commentTicket(s.deps, { ...input, body: ` ${body} ` })).resolves.toHaveProperty(
      "comment.body",
      body,
    );
    expect(s.tx.ticketComment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ body }) }),
    );
  });

  it.each([
    ["title", " "],
    ["priority", "invalid-marker"],
    ["status", "invalid-marker"],
  ])("keeps invalid %s updates rejected with field-level feedback", async (field, value) => {
    const s = mutationDeps();
    const result = await updateTicket(s.deps, {
      spaceId: "ws",
      userId: "user-1",
      id: "t1",
      [field]: value,
    });
    expect(result).toHaveProperty("error", expect.stringContaining(field));
    expect(result).toHaveProperty("error", expect.not.stringContaining("invalid-marker"));
    expect(s.prisma.board.findUnique).not.toHaveBeenCalled();
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
    expect(s.changes).not.toHaveBeenCalled();
  });

  it("uses public parameter names and keeps blank comments rejected", async () => {
    const s = mutationDeps();
    await expect(
      createTicket(s.deps, { spaceId: "ws", userId: "user-1", title: "Ship" }),
    ).resolves.toHaveProperty("error", expect.stringContaining("ownerBotId"));
    const result = await commentTicket(s.deps, { spaceId: "ws", id: "", body: " " });
    expect(result).toHaveProperty("error", expect.stringContaining("id:"));
    expect(result).toHaveProperty("error", expect.stringContaining("body:"));
    expect(result).toHaveProperty("error", expect.not.stringContaining("ticketId"));
    expect(s.prisma.board.findUnique).not.toHaveBeenCalled();
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
    expect(s.changes).not.toHaveBeenCalled();
  });

  it("allocates a number and wakes the assigned bot once", async () => {
    const s = mutationDeps();
    const result = await createTicket(s.deps, {
      spaceId: "ws",
      botId: "bot-1",
      userId: "user-1",
      title: "  Ship  ",
      ownerBotId: "bot-2",
    });
    expect(result).toEqual({
      ticket: expect.objectContaining({ ref: "RAK-1", title: "Ship", assigneeBotId: "bot-2" }),
    });
    expect(s.tx.board.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { nextNumber: { increment: 1 } } }),
    );
    expect(s.changes).toHaveBeenCalledOnce();
    expect(s.changes).toHaveBeenCalledWith(expect.objectContaining({ wakeAssignee: true }));
  });
  it("wakes on an actual reassignment once, and never on status edits or repeated assignment", async () => {
    const s = mutationDeps();
    await updateTicket(s.deps, {
      spaceId: "ws",
      userId: "user-1",
      id: "t1",
      ownerBotId: "bot-2",
      status: "doing",
    });
    expect(s.changes).toHaveBeenCalledWith(
      expect.objectContaining({ wakeAssignee: true, assigneeBotId: "bot-2" }),
    );
    await updateTicket(s.deps, {
      spaceId: "ws",
      userId: "user-1",
      id: "t1",
      ownerBotId: "bot-2",
      status: "done",
    });
    expect(
      s.changes.mock.calls.map(([value]) => (value as { wakeAssignee: boolean }).wakeAssignee),
    ).toEqual([true, false]);
    expect(s.tx.ticket.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "done", completedAt: expect.any(Date) }),
      }),
    );
  });
  it("does not wake a bot creating or assigning a ticket to itself", async () => {
    const s = mutationDeps();
    await createTicket(s.deps, { spaceId: "ws", userId: "user-1", botId: "bot-1", title: "Ship" });
    await updateTicket(s.deps, {
      spaceId: "ws",
      userId: "user-1",
      id: "t1",
      ownerBotId: "bot-2",
      botId: "bot-2",
    });
    expect(s.changes.mock.calls.map(([value]) => value.wakeAssignee)).toEqual([false, false]);
  });
  it("comments without waking the owner", async () => {
    const s = mutationDeps();
    const result = await commentTicket(s.deps, {
      spaceId: "ws",
      botId: "bot-1",
      id: "t1",
      body: " Ready ",
    });
    expect(result).toHaveProperty("comment.authorName", "Planner");
    expect(s.tx.ticketComment.create).toHaveBeenCalledWith({
      include: { authorBot: { select: { name: true } }, authorUser: { select: { name: true } } },
      data: expect.objectContaining({ body: "Ready", ticketId: "t1" }),
    });
    expect(s.changes).toHaveBeenCalledWith(expect.objectContaining({ wakeAssignee: false }));
  });
  it("reads tickets with their comments", async () => {
    const s = mutationDeps();
    await expect(getTicket(s.deps, { spaceId: "ws", ref: "RAK-1" })).resolves.toEqual({
      ticket: expect.objectContaining({ ref: "RAK-1" }),
      comments: [],
    });
    expect(s.prisma.ticket.findFirst).toHaveBeenCalledWith({
      where: { number: 1, spaceId: "ws", boardId: "board-1" },
      include: { fieldValues: true },
    });
  });
  it("only assigns the acting user's own bots", async () => {
    const s = mutationDeps();
    s.prisma.bot.findFirst.mockResolvedValue(null as never);
    await expect(
      createTicket(s.deps, {
        spaceId: "ws",
        botId: "bot-1",
        userId: "user-1",
        title: "Ship",
        ownerBotId: "other-members-bot",
      }),
    ).resolves.toEqual({ error: "Unknown bot." });
    await expect(
      updateTicket(s.deps, {
        spaceId: "ws",
        userId: "user-1",
        id: "t1",
        ownerBotId: "other-members-bot",
      }),
    ).resolves.toEqual({ error: "Unknown bot." });
    for (const [query] of s.prisma.bot.findFirst.mock.calls as unknown as [unknown][]) {
      expect(query).toEqual({
        where: { id: "other-members-bot", spaceId: "ws", userId: "user-1", archivedAt: null },
        select: { id: true },
      });
    }
    expect(s.prisma.bot.findFirst).toHaveBeenCalledTimes(2);
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
    expect(s.changes).not.toHaveBeenCalled();
  });
  it("rejects invalid input and foreign owners before a write", async () => {
    const s = mutationDeps();
    await expect(
      createTicket(s.deps, { spaceId: "ws", userId: "user-1", botId: "bot-1", title: " " }),
    ).resolves.toHaveProperty("error");
    s.prisma.bot.findFirst.mockResolvedValueOnce(null as never);
    await expect(
      updateTicket(s.deps, { spaceId: "ws", userId: "user-1", id: "t1", ownerBotId: "foreign" }),
    ).resolves.toHaveProperty("error");
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("custom ticket fields by name", () => {
  const team = fieldRow("Team", { required: true, choices: ["Core", "Web"] });
  const estimate = fieldRow("Estimate", { type: "number" });
  const due = fieldRow("Due", { type: "date" });
  const base = { spaceId: "ws", userId: "user-1", botId: "bot-1" };

  it("writes a created ticket's values by field id and returns them by name", async () => {
    const s = mutationDeps(ticket(), [team, estimate, due]);
    const result = await createTicketWithFieldNames(s.deps, {
      ...base,
      title: "Ship",
      fields: { Estimate: 3, Team: "Core" },
    });

    expect(s.tx.ticket.create.mock.calls[0]?.[0].data.fieldValues.createMany.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fieldId: team.id, textValue: "Core" }),
        expect.objectContaining({ fieldId: estimate.id, numberValue: 3 }),
      ]),
    );
    expect(result).toHaveProperty("ticket.fields", { Team: "Core", Estimate: 3 });
  });

  it("writes an update's values by field id", async () => {
    const s = mutationDeps(ticket(), [team, estimate, due]);
    await updateTicketWithFieldNames(s.deps, { ...base, id: "t1", fields: { Due: "2026-02-03" } });

    expect(s.tx.ticketFieldValue.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ fieldId: due.id, ticketId: "t1" })],
    });
  });

  it("clears a value with null", async () => {
    const s = mutationDeps(ticket(), [team, estimate]);
    await updateTicketWithFieldNames(s.deps, { ...base, id: "t1", fields: { Estimate: null } });

    expect(s.tx.ticketFieldValue.deleteMany).toHaveBeenCalledWith({
      where: { ticketId: "t1", fieldId: { in: [estimate.id] } },
    });
    expect(s.tx.ticketFieldValue.createMany).toHaveBeenCalledWith({ data: [] });
  });

  it("answers an unknown name with the board's field names and writes nothing", async () => {
    const s = mutationDeps(ticket(), [team, estimate]);
    const result = await createTicketWithFieldNames(s.deps, {
      ...base,
      title: "Ship",
      fields: { Squad: "Core" },
    });

    expect(result).toEqual({ error: "Unknown field Squad. Fields: Team, Estimate." });
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("names every required field a new ticket lacks", async () => {
    const s = mutationDeps(ticket(), [team, fieldRow("Area", { required: true }), estimate]);
    const result = await createTicketWithFieldNames(s.deps, { ...base, title: "Ship" });

    expect(result).toEqual({ error: "Team, Area are required." });
  });

  it("reports a bad value by the field's name, not its id", async () => {
    const s = mutationDeps(ticket(), [estimate]);
    const result = await updateTicketWithFieldNames(s.deps, {
      ...base,
      id: "t1",
      fields: { Estimate: "soon" },
    });

    expect(result).toEqual({ error: "Estimate must be a number." });
  });

  it("lists definitions once and each ticket's values by name", async () => {
    const withValues = ticket({
      fieldValues: [storedValue(estimate.id, 2), storedValue(team.id, "Web")],
    });
    const prisma = {
      ...boardSpace([team, estimate]),
      ticket: { findMany: vi.fn(async () => [withValues, ticket({ id: "t2", number: 2 })]) },
    };

    const result = (await listBoardTickets({ prisma } as never, { spaceId: "ws" })) as {
      boardFields: unknown;
      tickets: { fields?: unknown }[];
    };

    expect(result.boardFields).toEqual([
      { name: "Team", type: "text", required: true, choices: ["Core", "Web"] },
      { name: "Estimate", type: "number" },
    ]);
    expect(result.tickets.map((row) => row.fields)).toEqual([
      { Team: "Web", Estimate: 2 },
      undefined,
    ]);
  });

  it("keeps a page with definitions inside the result budget", async () => {
    const rows = Array.from({ length: 50 }, (_, index) =>
      ticket({
        id: `t${index}`,
        number: index + 1,
        description: "x".repeat(200),
        fieldValues: [storedValue(team.id, "y".repeat(300))],
      }),
    );
    const prisma = {
      ...boardSpace([fieldRow("Team", { choices: ["z".repeat(100)] })]),
      ticket: { findMany: vi.fn(async () => rows) },
    };

    const result = (await listBoardTickets({ prisma } as never, { spaceId: "ws" })) as {
      tickets: unknown[];
      nextCursor?: string;
    };

    expect(JSON.stringify(result).length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT);
    expect(result.tickets.length).toBeLessThan(50);
    expect(result.nextCursor).toEqual(expect.any(String));
  });

  it("reads a ticket's values by name beside the board's fields", async () => {
    const s = mutationDeps(ticket({ fieldValues: [storedValue(estimate.id, 5)] }), [
      team,
      estimate,
    ]);
    const result = await getTicket(s.deps, { spaceId: "ws", ref: "RAK-1" });

    expect(result).toMatchObject({
      boardFields: [
        expect.objectContaining({ name: "Team" }),
        expect.objectContaining({ name: "Estimate" }),
      ],
      ticket: { fields: { Estimate: 5 } },
    });
  });
});
