import type { MessageBlock, ReplyQuote } from "@rakazo/contracts";
import {
  foldPeerReplies,
  hasVisibleMessageContent,
  isBackgroundInputBlock,
  isPeerReplyBlock,
  peerExchangeLines,
  projectBotMentions,
  projectMessageReactions,
  unreadDividerMessageId,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  canReadThreadBlocks,
  createThreadRunClassifier,
  exportMessagePages,
  findFirstUnreadMessageId,
  loadMessagePage,
  shouldForwardBackgroundThreadEvent,
  shouldForwardPeerThreadEvent,
} from "./thread-message-pages.js";

describe("thread message pages", () => {
  it("names each message's author with one lookup and omits deleted accounts", async () => {
    const row = (id: string, seq: number, authorUserId: string | null, replyTo?: unknown) => ({
      id,
      threadId: "thread-1",
      seq,
      role: "user",
      blocks: [{ kind: "text", text: id }],
      botId: null,
      authorUserId,
      replyToMessageId: replyTo ? "first" : null,
      replyQuote: null,
      replyTo: replyTo ?? null,
      runId: null,
      createdAt: new Date("2026-10-22T00:00:00.000Z"),
    });
    const first = row("first", 1, "user-a");
    const rows = [
      row("gone", 3, "user-deleted"),
      row("reply", 2, "user-b", { ...first, threadId: "thread-1" }),
      first,
    ];
    const users = vi.fn(async (_args: unknown) => [
      { id: "user-a", name: "Ana" },
      { id: "user-b", name: "Bea" },
    ]);
    const prisma = {
      message: { findMany: vi.fn(async () => rows) },
      user: { findMany: users },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 3);

    expect(users).toHaveBeenCalledTimes(1);
    expect(users.mock.calls[0]?.[0]).toEqual({
      where: { id: { in: expect.arrayContaining(["user-deleted", "user-b", "user-a"]) } },
      select: { id: true, name: true },
    });
    const byId = new Map(page.messages.map((message) => [message.id, message]));
    expect(byId.get("first")?.author).toEqual({ id: "user-a", name: "Ana" });
    expect(byId.get("reply")?.author).toEqual({ id: "user-b", name: "Bea" });
    expect(byId.get("reply")?.replyPreview?.author).toEqual({ id: "user-a", name: "Ana" });
    expect(byId.get("gone")).not.toHaveProperty("author");
  });

  it("loads a page whose row holds no block list as a message without blocks", async () => {
    const row = (id: string, seq: number, blocks: unknown) => ({
      id,
      threadId: "thread-1",
      seq,
      role: "bot",
      blocks,
      botId: "bot-1",
      authorUserId: null,
      replyToMessageId: null,
      replyQuote: null,
      replyTo: null,
      runId: null,
      createdAt: new Date("2026-10-22T00:00:00.000Z"),
    });
    const prisma = {
      message: {
        findMany: vi.fn(async () => [
          row("fine", 2, [{ kind: "text", text: "hello" }]),
          row("broken", 1, { kind: "text", text: "not a list" }),
        ]),
      },
      user: { findMany: vi.fn(async () => []) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 2);

    expect(page.messages.map((message) => [message.id, message.blocks])).toEqual([
      ["broken", []],
      ["fine", [{ kind: "text", text: "hello" }]],
    ]);
  });

  it("forwards peer waiting, ask, and text events on an open thread", () => {
    expect(shouldForwardPeerThreadEvent({ type: "run.waiting_input", payload: {} })).toBe(true);
    expect(shouldForwardPeerThreadEvent({ type: "computer.takeover.requested", payload: {} })).toBe(
      true,
    );
    expect(
      shouldForwardPeerThreadEvent({
        type: "thread.message.created",
        payload: { blocks: [{ kind: "ask", text: "Pick one" }] },
      }),
    ).toBe(true);
    expect(
      shouldForwardPeerThreadEvent({
        type: "thread.message.created",
        payload: { blocks: [{ kind: "text", text: "peer body" }] },
      }),
    ).toBe(true);
    expect(
      shouldForwardPeerThreadEvent({
        type: "thread.progress",
        payload: {},
      }),
    ).toBe(false);
  });

  it.each(["thread.message.created", "thread.message.updated"])(
    "forwards peer charts in %s while keeping background output hidden",
    (type) => {
      const chart = { kind: "chart", name: "Results", spec: {}, data: [] };
      // A page a peer run saved is its reply too.
      const page = { kind: "page", pageId: "page-1", version: 1, title: "Results" };
      for (const blocks of [
        [chart],
        [{ kind: "text", text: "Results" }, chart],
        [page],
        [
          {
            kind: "products",
            items: [{ title: "Kettle", images: ["https://images.example.test/photo.png"] }],
          },
        ],
      ]) {
        expect(shouldForwardPeerThreadEvent({ type, payload: { blocks } })).toBe(true);
        expect(shouldForwardBackgroundThreadEvent({ type, payload: { blocks } })).toBe(false);
      }
      expect(
        shouldForwardPeerThreadEvent({
          type,
          payload: { blocks: [{ kind: "steps", steps: [{ label: "Tool", count: 1 }] }] },
        }),
      ).toBe(false);
      expect(
        shouldForwardPeerThreadEvent({ type: "thread.progress", payload: { blocks: [chart] } }),
      ).toBe(false);
    },
  );

  it.each([undefined, { seq: 2 }])(
    "keeps peer charts in normal history, including around pages (%s)",
    async (around) => {
      const chart = { kind: "chart", name: "Results", spec: {}, data: [] };
      const rows = [
        { id: "background-chart", runId: "run-background", blocks: [chart] },
        { id: "peer-activity", runId: "run-peer", blocks: [{ kind: "steps", steps: [] }] },
        {
          id: "peer-mixed",
          runId: "run-peer",
          blocks: [{ kind: "text", text: "Results" }, chart],
        },
        { id: "peer-chart", runId: "run-peer", blocks: [chart] },
        {
          id: "peer-products",
          runId: "run-peer",
          blocks: [
            {
              kind: "products",
              items: [{ title: "Kettle", images: ["https://images.example.test/photo.png"] }],
            },
          ],
        },
        {
          id: "peer-page",
          runId: "run-peer",
          blocks: [{ kind: "page", pageId: "page-1", version: 1, title: "Results" }],
        },
      ].map((row, index) => ({
        ...row,
        threadId: "thread-1",
        seq: 6 - index,
        role: "bot",
        botId: "bot-1",
        replyToMessageId: null,
        replyQuote: null,
        createdAt: new Date("2026-08-16T00:00:00.000Z"),
      }));
      const prisma = {
        message: {
          findMany: vi.fn(async () => (around ? [...rows].reverse() : rows)),
          findFirst: vi.fn(async () => null),
        },
        run: {
          findMany: vi.fn(async () => [
            { id: "run-peer", trigger: "bot_message" },
            { id: "run-background", trigger: "tickets" },
          ]),
        },
      } as unknown as PrismaClient;

      const page = await loadMessagePage(prisma, "thread-1", undefined, 6, around);

      expect(page.messages.map((message) => message.id)).toEqual([
        "peer-page",
        "peer-products",
        "peer-chart",
        "peer-mixed",
      ]);
      expect(page.messages.map((message) => message.blocks)).toEqual([
        rows[5]?.blocks,
        rows[4]?.blocks,
        rows[3]?.blocks,
        rows[2]?.blocks,
      ]);
    },
  );

  it.each(["thread.message.created", "thread.message.updated"])(
    "forwards peer attachments but rejects activity for %s",
    (type) => {
      for (const kind of ["file", "image"]) {
        expect(
          shouldForwardPeerThreadEvent({
            type,
            payload: { blocks: [{ kind, artifactId: "artifact-1", name: "attachment" }] },
          }),
        ).toBe(true);
      }
      expect(
        shouldForwardPeerThreadEvent({
          type,
          payload: { blocks: [{ kind: "steps", steps: [{ label: "Tool", count: 1 }] }] },
        }),
      ).toBe(false);
    },
  );

  it("keeps peer file-only and image-only replies on normal pages but drops activity", async () => {
    const rows = [
      { id: "peer-activity", blocks: [{ kind: "steps", steps: [{ label: "Tool", count: 1 }] }] },
      {
        id: "peer-image",
        blocks: [
          { kind: "image", artifactId: "image-1", name: "photo.png", mimeType: "image/png" },
        ],
      },
      {
        id: "peer-file",
        blocks: [
          { kind: "file", artifactId: "file-1", name: "report.txt", mimeType: "text/plain" },
        ],
      },
    ].map((row, index) => ({
      ...row,
      threadId: "thread-1",
      seq: 3 - index,
      role: "bot",
      botId: "bot-1",
      replyToMessageId: null,
      runId: "run-peer",
      createdAt: new Date("2026-08-16T00:00:00.000Z"),
    }));
    const prisma = {
      message: { findMany: vi.fn(async () => rows) },
      run: { findMany: vi.fn(async () => [{ id: "run-peer", trigger: "bot_message" }]) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 3);

    expect(page.messages.map((message) => message.id)).toEqual(["peer-file", "peer-image"]);
    expect(page.messages.map((message) => message.blocks)).toEqual([
      rows[2]?.blocks,
      rows[1]?.blocks,
    ]);
  });

  it.each([
    ["bot_message", "peer"],
    ["tickets", "background"],
    ["user", "ordinary"],
    [null, "ordinary"],
  ])("classifies a run with trigger %s once for live events", async (trigger, kind) => {
    const findUnique = vi.fn(async () => (trigger === null ? null : { trigger }));
    const prisma = { run: { findUnique } } as unknown as PrismaClient;
    const classifyRun = createThreadRunClassifier(prisma);

    await expect(Promise.all([classifyRun("run"), classifyRun("run")])).resolves.toEqual([
      kind,
      kind,
    ]);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it("forwards only explicit user contact from a background run", () => {
    expect(
      shouldForwardBackgroundThreadEvent({
        type: "thread.message.created",
        payload: { blocks: [{ kind: "text", text: "Working" }] },
      }),
    ).toBe(false);
    expect(
      shouldForwardBackgroundThreadEvent({
        type: "thread.message.created",
        payload: { blocks: [{ kind: "ask", text: "Pick one" }] },
      }),
    ).toBe(true);
    expect(
      shouldForwardBackgroundThreadEvent({
        type: "thread.message.created",
        payload: { blocks: [{ kind: "computer", text: "Needs you" }] },
      }),
    ).toBe(true);
    for (const type of ["thread.message.created", "thread.message.updated"]) {
      expect(
        shouldForwardBackgroundThreadEvent({
          type,
          payload: { blocks: [{ kind: "mcp_approval" }] },
        }),
      ).toBe(true);
    }
    expect(shouldForwardBackgroundThreadEvent({ type: "run.started", payload: {} })).toBe(false);
    expect(shouldForwardBackgroundThreadEvent({ type: "run.waiting_input", payload: {} })).toBe(
      true,
    );
    expect(
      shouldForwardBackgroundThreadEvent({ type: "computer.takeover.requested", payload: {} }),
    ).toBe(true);
    expect(shouldForwardBackgroundThreadEvent({ type: "run.completed", payload: {} })).toBe(true);
    expect(shouldForwardBackgroundThreadEvent({ type: "run.failed", payload: {} })).toBe(true);
    expect(shouldForwardBackgroundThreadEvent({ type: "run.cancelled", payload: {} })).toBe(true);
    expect(shouldForwardBackgroundThreadEvent({ type: "thread.progress", payload: {} })).toBe(
      false,
    );
  });

  it("hides ticket-run output from the transcript but keeps user-input cards", async () => {
    const rows = [
      {
        id: "message-computer",
        blocks: [{ kind: "computer", state: "Needs you", text: "Sign in" }],
      },
      { id: "message-approval", blocks: [{ kind: "mcp_approval" }] },
      { id: "message-final", blocks: [{ kind: "text", text: "Closed the ticket." }] },
      {
        id: "message-steps",
        blocks: [{ kind: "steps", steps: [{ label: "Ticket comment", count: 1 }] }],
      },
      { id: "message-user", blocks: [{ kind: "text", text: "Visible answer" }] },
    ].map((row, index) => ({
      ...row,
      threadId: "thread-1",
      seq: 4 - index,
      role: "bot",
      botId: "bot-1",
      replyToMessageId: null,
      runId: row.id === "message-user" ? "run-user" : "run-ticket",
      clientNonce: null,
      createdAt: new Date("2026-08-16T00:00:01.000Z"),
    }));
    const findMany = vi.fn(async () => rows);
    const prisma = {
      message: { findMany },
      run: { findMany: vi.fn(async () => [{ id: "run-ticket", trigger: "tickets" }]) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 6);

    expect(page.messages.map((message) => message.id)).toEqual([
      "message-user",
      "message-approval",
      "message-computer",
    ]);
  });

  it("keeps peer receipt rows when filtering peer-run output from pages", async () => {
    const findMany = vi.fn(async () => [
      {
        id: "message-reply",
        threadId: "thread-1",
        seq: 3,
        role: "bot",
        blocks: [{ kind: "text", text: "Echoed peer reply" }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-peer",
        createdAt: new Date("2026-08-16T00:00:03.000Z"),
      },
      {
        id: "message-received",
        threadId: "thread-1",
        seq: 2,
        role: "user",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: "bot-2",
            fromBotName: "Coder",
            text: "Done.",
          },
        ],
        botId: null,
        replyToMessageId: null,
        runId: "run-peer",
        createdAt: new Date("2026-08-16T00:00:02.000Z"),
      },
      {
        id: "message-user",
        threadId: "thread-1",
        seq: 1,
        role: "bot",
        blocks: [{ kind: "text", text: "Visible answer" }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-user",
        createdAt: new Date("2026-08-16T00:00:01.000Z"),
      },
    ]);
    const prisma = {
      message: { findMany },
      run: { findMany: vi.fn(async () => [{ id: "run-peer" }]) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 3);

    expect(page.messages.map((message) => message.id)).toEqual([
      "message-user",
      "message-received",
      "message-reply",
    ]);
  });

  it("filters peer-run activity when its receipt is outside the loaded page", async () => {
    const findMany = vi.fn(async () => [
      {
        id: "message-peer",
        threadId: "thread-1",
        seq: 2,
        role: "bot",
        blocks: [{ kind: "steps", steps: [{ label: "Echoed peer reply", count: 1 }] }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-peer",
        createdAt: new Date("2026-08-16T00:00:02.000Z"),
      },
      {
        id: "message-user",
        threadId: "thread-1",
        seq: 1,
        role: "bot",
        blocks: [{ kind: "text", text: "Visible answer" }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-user",
        createdAt: new Date("2026-08-16T00:00:01.000Z"),
      },
    ]);
    const prisma = {
      message: { findMany },
      run: { findMany: vi.fn(async () => [{ id: "run-peer" }]) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 2);

    expect(page.messages.map((message) => message.id)).toEqual(["message-user"]);
  });

  it("keeps peer text around-page targets and omits peer activity", async () => {
    const findMany = vi.fn(async () => [
      {
        id: "message-user",
        threadId: "thread-1",
        seq: 4,
        role: "bot",
        blocks: [{ kind: "text", text: "Visible answer" }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-user",
        createdAt: new Date("2026-08-16T00:00:04.000Z"),
      },
      {
        id: "message-peer-activity",
        threadId: "thread-1",
        seq: 5,
        role: "bot",
        blocks: [{ kind: "steps", steps: [{ label: "Message bot", count: 1 }] }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-peer",
        createdAt: new Date("2026-08-16T00:00:05.000Z"),
      },
      {
        id: "message-peer-target",
        threadId: "thread-1",
        seq: 6,
        role: "bot",
        blocks: [{ kind: "text", text: "Peer reply" }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-peer",
        createdAt: new Date("2026-08-16T00:00:06.000Z"),
      },
    ]);
    const findFirst = vi.fn(async () => ({ id: "earlier-message" }));
    const runFindMany = vi.fn(async () => [{ id: "run-peer" }]);
    const prisma = {
      message: { findMany, findFirst },
      run: { findMany: runFindMany },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 4, {
      messageId: "message-peer-target",
      seq: 6,
    });

    expect(page.messages.map((message) => message.id)).toEqual([
      "message-user",
      "message-peer-target",
    ]);
    expect(runFindMany).toHaveBeenCalled();
  });

  it("keeps peer receipt and text around-page targets in the normal transcript page", async () => {
    const findMany = vi.fn(async () => [
      {
        id: "message-user",
        threadId: "thread-1",
        seq: 4,
        role: "bot",
        blocks: [{ kind: "text", text: "Visible answer" }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-user",
        createdAt: new Date("2026-08-16T00:00:04.000Z"),
      },
      {
        id: "message-peer-receipt",
        threadId: "thread-1",
        seq: 5,
        role: "user",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: "bot-2",
            fromBotName: "Coder",
            text: "Done.",
          },
        ],
        botId: null,
        replyToMessageId: null,
        runId: "run-peer",
        createdAt: new Date("2026-08-16T00:00:05.000Z"),
      },
      {
        id: "message-peer-text",
        threadId: "thread-1",
        seq: 6,
        role: "bot",
        blocks: [{ kind: "text", text: "Peer reply" }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-peer",
        createdAt: new Date("2026-08-16T00:00:06.000Z"),
      },
    ]);
    const findFirst = vi.fn(async () => null);
    const prisma = {
      message: { findMany, findFirst },
      run: { findMany: vi.fn(async () => [{ id: "run-peer" }]) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 4, {
      messageId: "message-peer-receipt",
      seq: 5,
    });

    expect(page.messages.map((message) => message.id)).toEqual([
      "message-user",
      "message-peer-receipt",
      "message-peer-text",
    ]);
  });

  it("returns peer-run output for the dedicated bot messages view", async () => {
    const findMany = vi.fn(async () => [
      {
        id: "message-peer",
        threadId: "thread-1",
        seq: 1,
        role: "bot",
        blocks: [{ kind: "text", text: "Peer reply" }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-peer",
        createdAt: new Date("2026-08-16T00:00:01.000Z"),
      },
    ]);
    const prisma = {
      message: { findMany, findFirst: vi.fn(async () => null) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(
      prisma,
      "thread-1",
      undefined,
      2,
      { messageId: "message-peer", seq: 1 },
      true,
    );

    expect(page.messages.map((message) => message.id)).toEqual(["message-peer"]);
  });

  it("scans past a page containing only hidden peer-run activity", async () => {
    const row = (seq: number, runId: string, kind: "text" | "steps" = "text") => ({
      id: `message-${seq}`,
      threadId: "thread-1",
      seq,
      role: "bot",
      blocks:
        kind === "steps"
          ? [{ kind: "steps", steps: [{ label: String(seq), count: 1 }] }]
          : [{ kind: "text", text: String(seq) }],
      botId: "bot-1",
      replyToMessageId: null,
      runId,
      createdAt: new Date("2026-08-16T00:00:00.000Z"),
    });
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([
        row(4, "run-peer", "steps"),
        row(3, "run-peer", "steps"),
        row(2, "run-peer", "steps"),
      ])
      .mockResolvedValueOnce([row(1, "run-user")]);
    const prisma = {
      message: { findMany },
      run: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ id: "run-peer" }])
          .mockResolvedValueOnce([]),
      },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 2);

    expect(page.messages.map((message) => message.id)).toEqual(["message-1"]);
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it("scans past a receipt-only page so web can reach older user-visible rows", async () => {
    const receiptRows = [
      {
        id: "message-receipt-b",
        threadId: "thread-1",
        seq: 3,
        role: "user",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: "bot-2",
            fromBotName: "Coder",
            text: "Done.",
          },
        ],
        botId: null,
        replyToMessageId: null,
        runId: "run-peer",
        createdAt: new Date("2026-08-16T00:00:03.000Z"),
      },
      {
        id: "message-receipt-a",
        threadId: "thread-1",
        seq: 2,
        role: "user",
        blocks: [
          {
            kind: "bot_message_sent",
            toBotId: "bot-2",
            toBotName: "Coder",
            text: "Check this.",
          },
        ],
        botId: null,
        replyToMessageId: null,
        runId: "run-user",
        createdAt: new Date("2026-08-16T00:00:02.000Z"),
      },
      {
        id: "message-lookahead",
        threadId: "thread-1",
        seq: 1,
        role: "bot",
        blocks: [{ kind: "text", text: "Older visible answer" }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-user",
        createdAt: new Date("2026-08-16T00:00:01.000Z"),
      },
    ];
    const olderRows = [
      {
        id: "message-user",
        threadId: "thread-1",
        seq: 1,
        role: "bot",
        blocks: [{ kind: "text", text: "Older visible answer" }],
        botId: "bot-1",
        replyToMessageId: null,
        runId: "run-user",
        createdAt: new Date("2026-08-16T00:00:01.000Z"),
      },
    ];
    const findMany = vi.fn().mockResolvedValueOnce(receiptRows).mockResolvedValueOnce(olderRows);
    const prisma = {
      message: { findMany },
      run: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ id: "run-peer" }])
          .mockResolvedValueOnce([]),
      },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 2);

    expect(page.messages.map((message) => message.id)).toEqual(["message-user"]);
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  const peerReceipt = (seq: number, markUnread?: true) => ({
    id: `message-receipt-${seq}`,
    threadId: "thread-1",
    seq,
    role: "user",
    blocks: [
      {
        kind: "bot_message_received",
        fromBotId: "bot-2",
        fromBotName: "Coder",
        text: "Done.",
        ...(markUnread ? { markUnread } : {}),
      },
    ],
    botId: null,
    replyToMessageId: null,
    runId: markUnread ? null : "run-peer",
    createdAt: new Date(Date.UTC(2026, 7, 16, 0, 0, seq)),
  });

  it("carries a saved update across quiet pages to the latest ordinary reply", async () => {
    const reply = {
      ...peerReceipt(2),
      role: "bot",
      runId: null,
      blocks: [{ kind: "text", text: "Older visible answer." }],
    };
    const rows = [
      peerReceipt(6, true),
      peerReceipt(5),
      peerReceipt(4),
      peerReceipt(3),
      reply,
      { ...reply, id: "message-1", seq: 1 },
    ];
    const findMany = vi.fn(async ({ where, take }) =>
      rows.filter((row) => row.seq < (where.seq?.lt ?? Number.POSITIVE_INFINITY)).slice(0, take),
    );
    const prisma = {
      message: { findMany },
      run: { findMany: vi.fn(async () => [{ id: "run-peer", trigger: "bot_message" }]) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 2);

    expect(page.messages.map((message) => message.id)).toEqual([
      "message-receipt-2",
      "message-receipt-6",
    ]);
    expect(page.messages[1]?.blocks[0]).toMatchObject({ markUnread: true });
    expect(page.olderCursor).toBe(2);
    expect(findMany).toHaveBeenCalledTimes(3);
    const previous = await loadMessagePage(prisma, "thread-1", page.olderCursor ?? undefined, 2);
    expect(previous.messages.map((message) => message.seq)).toEqual([1]);
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { threadId: "thread-1", seq: { lt: 2 } } }),
    );
  });

  it("keeps a file receipt alongside a carried update when reopening a chat", async () => {
    const receipt = peerReceipt(2);
    const file = { kind: "file", artifactId: "file-1", name: "report.txt", mimeType: "text/plain" };
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([peerReceipt(5, true), peerReceipt(4), peerReceipt(3), receipt])
      .mockResolvedValueOnce([
        { ...receipt, blocks: [...receipt.blocks, file] },
        { ...peerReceipt(1), role: "bot", runId: null, blocks: [{ kind: "text", text: "Done." }] },
      ]);
    const prisma = {
      message: { findMany },
      run: { findMany: vi.fn(async () => [{ id: "run-peer", trigger: "bot_message" }]) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 3);

    expect(page.messages.map((message) => message.seq)).toEqual([1, 2, 5]);
    expect(page.messages[1]?.blocks).toContainEqual(file);
    expect(page.olderCursor).toBeNull();
  });

  it("recovers displaced file receipts when paging past quiet updates", async () => {
    const file = { kind: "file", artifactId: "file-1", name: "report.txt", mimeType: "text/plain" };
    const attachment = peerReceipt(7);
    const sharedFile = peerReceipt(6);
    const reply = {
      ...peerReceipt(8),
      role: "bot",
      runId: null,
      blocks: [{ kind: "text", text: "Visible answer." }],
    };
    const rows = [
      peerReceipt(12, true),
      peerReceipt(11),
      peerReceipt(10),
      peerReceipt(9),
      reply,
      { ...attachment, blocks: [...attachment.blocks, file] },
      {
        ...sharedFile,
        blocks: sharedFile.blocks.map((block) => ({ ...block, hasSharedFiles: true })),
      },
      peerReceipt(5),
      { ...reply, seq: 4, id: "older-reply" },
    ];
    const prisma = {
      message: {
        findMany: vi.fn(async ({ where, take }) =>
          rows
            .filter((row) => row.seq < (where.seq?.lt ?? Number.POSITIVE_INFINITY))
            .slice(0, take),
        ),
      },
      run: { findMany: vi.fn(async () => [{ id: "run-peer", trigger: "bot_message" }]) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 3);
    const older = await loadMessagePage(prisma, "thread-1", page.olderCursor ?? undefined, 3);

    expect(older.messages.map((message) => message.seq)).toEqual([4, 6, 7]);
  });

  it("keeps the latest ordinary reply when receipts fill the remaining page", async () => {
    const olderReply = {
      ...peerReceipt(1),
      role: "bot",
      runId: null,
      blocks: [{ kind: "text", text: "Older answer." }],
    };
    const latestReply = { ...olderReply, id: "latest-reply", seq: 2 };
    const rows = [
      peerReceipt(7, true),
      peerReceipt(6),
      peerReceipt(5),
      peerReceipt(4),
      peerReceipt(3),
      latestReply,
      olderReply,
    ];
    const prisma = {
      message: {
        findMany: vi.fn(async ({ where, take }) =>
          rows
            .filter((row) => row.seq < (where.seq?.lt ?? Number.POSITIVE_INFINITY))
            .slice(0, take),
        ),
      },
      run: { findMany: vi.fn(async () => [{ id: "run-peer", trigger: "bot_message" }]) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 3);

    expect(page.messages.map((message) => message.seq)).toEqual([2, 3, 4, 7]);
    expect(page.olderCursor).toBe(2);
    const previous = await loadMessagePage(prisma, "thread-1", page.olderCursor ?? undefined, 3);
    expect(previous.messages.map((message) => message.seq)).toEqual([1]);
  });

  it("uses the page limit across multiple pages of saved updates", async () => {
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([peerReceipt(6, true), peerReceipt(5), peerReceipt(4, true)])
      .mockResolvedValueOnce([peerReceipt(4, true), peerReceipt(3, true)]);
    const prisma = {
      message: { findMany },
      run: { findMany: vi.fn(async () => [{ id: "run-peer", trigger: "bot_message" }]) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 2);

    expect(page.messages.map((message) => message.seq)).toEqual([4, 6]);
    expect(page.olderCursor).toBe(4);
  });

  it("returns a receipt-only page when the client displays peer receipts", async () => {
    const findMany = vi.fn(async () => [peerReceipt(3), peerReceipt(2), peerReceipt(1)]);
    const prisma = {
      message: { findMany },
      run: { findMany: vi.fn(async () => [{ id: "run-peer" }]) },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 2, undefined, false, true);

    expect(page.messages.map((message) => message.id)).toEqual([
      "message-receipt-2",
      "message-receipt-3",
    ]);
    expect(page.olderCursor).toBe(2);
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it("queries before the cursor and returns an ascending bounded page", async () => {
    const findMany = vi.fn(async () =>
      [5, 4, 3].map((seq) => ({
        id: `message-${seq}`,
        threadId: "thread-1",
        seq,
        role: "bot",
        blocks: [{ kind: "text", text: String(seq) }],
        runId: null,
        createdAt: new Date(`2026-08-16T00:00:0${seq}.000Z`),
      })),
    );
    const prisma = { message: { findMany } } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", 6, 2);

    expect(findMany).toHaveBeenCalledWith({
      where: { threadId: "thread-1", seq: { lt: 6 } },
      orderBy: { seq: "desc" },
      take: 3,
    });
    expect(page.messages.map((message) => message.seq)).toEqual([4, 5]);
    expect(page.olderCursor).toBe(4);
  });

  it("ends pagination when the database returns no lookahead row", async () => {
    const findMany = vi.fn(async () => [
      {
        id: "message-0",
        threadId: "thread-1",
        seq: 0,
        role: "user",
        blocks: [],
        runId: null,
        createdAt: new Date("2026-08-16T00:00:00.000Z"),
      },
    ]);
    const prisma = { message: { findMany } } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", 1, 2);

    expect(page.messages.map((message) => message.seq)).toEqual([0]);
    expect(page.olderCursor).toBeNull();
  });

  it.each([
    { target: 1, firstSeq: 1, older: null, cursor: null },
    { target: 5, firstSeq: 3, older: { id: "message-2" }, cursor: 3 },
  ])("loads a page around sequence $target", async ({ target, firstSeq, older, cursor }) => {
    const findFirst = vi.fn().mockResolvedValue(older);
    const sequences = [firstSeq, firstSeq + 1, firstSeq + 2];
    const findMany = vi.fn().mockResolvedValue(
      sequences.map((seq) => ({
        id: `message-${seq}`,
        threadId: "thread-1",
        seq,
        role: "bot",
        blocks: [],
        runId: null,
        createdAt: new Date(),
      })),
    );
    const prisma = {
      message: { findFirst, findMany },
    } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 4, { seq: target });

    expect(page.messages.map((message) => message.seq)).toEqual(sequences);
    expect(page.olderCursor).toBe(cursor);
    expect(page.coveredThroughSeq).toBe(target + 2);
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { threadId: "thread-1", seq: { lt: firstSeq } },
      select: { id: true },
    });
    expect(findMany).toHaveBeenCalledWith({
      where: { threadId: "thread-1", seq: { gte: Math.max(0, target - 2), lte: target + 2 } },
      orderBy: { seq: "asc" },
      take: 4,
    });
  });

  it("collects bounded pages into chronological export order", async () => {
    const row = (seq: number) => ({
      id: `message-${seq}`,
      threadId: "thread-1",
      seq,
      role: "bot",
      blocks: [],
      runId: null,
      createdAt: new Date("2026-08-16T00:00:00.000Z"),
    });
    const sizes = vi
      .fn()
      .mockResolvedValueOnce([
        { seq: 4, bytes: 800000 },
        { seq: 3, bytes: 800000 },
      ])
      .mockResolvedValueOnce([
        { seq: 2, bytes: 50 },
        { seq: 1, bytes: 50 },
      ])
      .mockResolvedValueOnce([{ seq: 0, bytes: 50 }]);
    const findMany = vi.fn(async ({ where }: { where: { seq: { in: number[] } } }) =>
      where.seq.in.slice().reverse().map(row),
    );
    const prisma = { $queryRaw: sizes, message: { findMany } } as unknown as PrismaClient;

    const pages = [];
    for await (const page of exportMessagePages(prisma, "thread-1", 2, { format: "manifest" }))
      pages.push(page);
    const messages = pages.reverse().flat();

    expect(messages.map((message) => message.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(findMany.mock.calls.map(([query]) => query.where.seq.in)).toEqual([
      [4],
      [3],
      [2, 1],
      [0],
    ]);
  });

  it("stops before looking up peer runs when a history read is cancelled", async () => {
    const controller = new AbortController();
    const run = { findMany: vi.fn() };
    const prisma = {
      $queryRaw: async () => [{ seq: 2, bytes: 50 }],
      message: {
        findMany: async () => {
          controller.abort();
          return [peerReceipt(2)];
        },
      },
      run,
    } as unknown as PrismaClient;
    await expect(
      exportMessagePages(prisma, "thread-1", 1, {
        format: "markdown",
        signal: controller.signal,
      }).next(),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(run.findMany).not.toHaveBeenCalled();
  });

  it("stops reading history when the export is cancelled", async () => {
    const signal = AbortSignal.abort();
    const findMany = vi.fn();
    const prisma = { message: { findMany } } as unknown as PrismaClient;
    await expect(
      exportMessagePages(prisma, "thread-1", 2, { format: "manifest", signal }).next(),
    ).rejects.toBe(signal.reason);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("derives callId from a call client nonce and leaves plain messages without one", async () => {
    const findMany = vi.fn(async () => [
      {
        id: "message-call",
        threadId: "thread-1",
        seq: 2,
        role: "user",
        blocks: [{ kind: "text", text: "Hey" }],
        botId: null,
        replyToMessageId: null,
        replyQuote: null,
        runId: null,
        clientNonce: "call:call-1:abc",
        createdAt: new Date("2026-08-16T00:00:02.000Z"),
      },
      {
        id: "message-plain",
        threadId: "thread-1",
        seq: 1,
        role: "user",
        blocks: [{ kind: "text", text: "Typed" }],
        botId: null,
        replyToMessageId: null,
        replyQuote: null,
        runId: null,
        clientNonce: "plain-nonce",
        createdAt: new Date("2026-08-16T00:00:01.000Z"),
      },
    ]);
    const prisma = { message: { findMany } } as unknown as PrismaClient;

    const page = await loadMessagePage(prisma, "thread-1", undefined, 2);

    expect(page.messages.map((message) => message.callId)).toEqual([undefined, "call-1"]);
  });
});

describe("authoritative reply previews", () => {
  it("serializes a parent outside the loaded page and marks deleted parents unavailable", async () => {
    const base = {
      threadId: "thread-1",
      role: "user",
      botId: null,
      runId: null,
      createdAt: new Date(),
      blocks: [{ kind: "text", text: "My reply" }],
    };
    const parent = {
      id: "older-parent",
      threadId: "thread-1",
      role: "bot",
      botId: "bot-1",
      blocks: [{ kind: "text", text: "**First** line\n\nSecond line" }],
    };
    const findMany = vi.fn().mockImplementation(async (args?: { where?: { id?: unknown } }) => {
      if (args?.where?.id) return [parent];
      return [
        {
          ...base,
          id: "reply-2",
          seq: 2,
          replyToMessageId: null,
          replyQuote: "First line",
        },
        {
          ...base,
          id: "reply-1",
          seq: 1,
          replyToMessageId: "older-parent",
          replyQuote: null,
        },
      ];
    });
    const page = await loadMessagePage(
      { message: { findMany } } as unknown as PrismaClient,
      "thread-1",
      undefined,
      100,
    );
    expect(page.messages[0]?.replyPreview).toEqual({
      role: "bot",
      botId: "bot-1",
      text: "First line",
    });
    expect(page.messages[1]?.replyPreview).toBeNull();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { threadId: "thread-1" },
      }),
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { threadId: "thread-1", id: { in: ["older-parent"] } },
      }),
    );
  });
  it("does not expose a parent from another thread", async () => {
    const row = {
      id: "reply",
      threadId: "thread-1",
      seq: 1,
      role: "user",
      blocks: [],
      botId: null,
      runId: null,
      createdAt: new Date(),
      replyToMessageId: "foreign",
      replyQuote: null,
    };
    const foreignParent = {
      id: "foreign",
      threadId: "other",
      role: "bot",
      botId: "other-bot",
      blocks: [{ kind: "text", text: "Private text" }],
    };
    const findMany = vi
      .fn()
      .mockImplementation(async (args?: { where?: { id?: unknown } }) =>
        args?.where?.id ? [foreignParent] : [row],
      );
    const page = await loadMessagePage(
      { message: { findMany } } as unknown as PrismaClient,
      "thread-1",
      undefined,
      100,
    );
    expect(page.messages[0]?.replyPreview).toBeNull();
    expect(JSON.stringify(page)).not.toContain("Private text");
  });
});

describe("reply target validation", () => {
  it.each([
    ["malformed text", [{ kind: "text", text: 12 }], null],
    ["null block", [null], null],
    ["non-array", {}, null],
    ["ask", [{ kind: "ask", text: "Which release?" }], "Which release?"],
    [
      "channel message",
      [
        {
          kind: "channel_message",
          provider: "test",
          channelId: "channel",
          fromAddress: "sender",
          fromLabel: "Sender",
          text: "Release notes",
        },
      ],
      "Release notes",
    ],
    [
      "chart",
      [{ kind: "chart", name: "Release adoption", spec: {}, data: [] }],
      "Release adoption",
    ],
  ])("serializes an outside-page %s target safely", async (_kind, blocks, text) => {
    const row = {
      id: "reply",
      threadId: "thread-1",
      seq: 100,
      role: "user",
      blocks: [{ kind: "text", text: "Follow up" }],
      botId: null,
      runId: null,
      createdAt: new Date("2026-10-08T12:00:00Z"),
      replyToMessageId: "older-parent",
      replyQuote: null,
    };
    const parent = {
      id: "older-parent",
      threadId: "thread-1",
      role: "bot",
      botId: "bot-1",
      blocks,
    };
    const prisma = {
      message: {
        findMany: vi
          .fn()
          .mockImplementation(async (args?: { where?: { id?: unknown } }) =>
            args?.where?.id ? [parent] : [row],
          ),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    } as unknown as PrismaClient;
    for (const around of [undefined, { seq: 100 }]) {
      const page = await loadMessagePage(prisma, "thread-1", undefined, 1, around);
      expect(page.messages.map((message) => message.id)).toEqual(["reply"]);
      expect(page.messages[0]?.replyPreview).toEqual(
        text === null ? null : { role: "bot", botId: "bot-1", text },
      );
    }
  });
});

it("derives attachment metadata from a validated parent outside the loaded page", async () => {
  const image = { kind: "image", artifactId: "parent-photo", name: "", mimeType: "image/png" };
  const row = {
    id: "reply",
    threadId: "thread",
    seq: 100,
    role: "user",
    blocks: [],
    botId: null,
    runId: null,
    createdAt: new Date(),
    replyToMessageId: "parent",
    replyQuote: null,
  };
  const parent = { id: "parent", threadId: "thread", role: "user", botId: null, blocks: [image] };
  const prisma = {
    message: {
      findMany: vi
        .fn()
        .mockImplementation(async (args?: { where?: { id?: unknown } }) =>
          args?.where?.id ? [parent] : [row],
        ),
    },
  } as unknown as PrismaClient;
  const page = await loadMessagePage(prisma, "thread", undefined, 1);
  expect(page.messages[0]?.replyPreview).toEqual({ role: "user", text: "", attachment: image });
});

describe("findFirstUnreadMessageId", () => {
  const users = [
    { id: "u1", name: "Ada" },
    { id: "u2", name: "Bea" },
  ];
  const baseRow = {
    threadId: "t1",
    runId: null as string | null,
    authorUserId: null as string | null,
    replyToMessageId: null as string | null,
    replyQuotes: null as unknown,
  };
  const row = (seq: number, over: Record<string, unknown> = {}) => {
    const role = (over.role as string) ?? "bot";
    return {
      ...baseRow,
      id: `m${seq}`,
      seq,
      role,
      botId: role === "bot" ? "b1" : null,
      blocks: [{ kind: "text", text: `m${seq}` }] as unknown,
      ...over,
    };
  };
  const blk = {
    step: [{ kind: "steps", steps: [{ label: "T", count: 1 }] }],
    child: [{ kind: "child_bot", botId: "b2", name: "H", status: "created" }],
    childArchived: [{ kind: "child_bot", botId: "b2", name: "H", status: "archived" }],
    sent: (markUnread?: true) => [
      {
        kind: "bot_message_sent",
        toBotId: "b2",
        toBotName: "P",
        text: "Go",
        ...(markUnread ? { markUnread } : {}),
      },
    ],
    recv: (intent?: string, markUnread?: true) => [
      {
        kind: "bot_message_received",
        fromBotId: "b2",
        fromBotName: "P",
        text: "Ok",
        ...(intent ? { intent } : {}),
        ...(markUnread ? { markUnread } : {}),
      },
    ],
    appConnect: (requestedByUserId: string) => [
      {
        kind: "app_connect",
        provider: "gmail",
        label: "Gmail",
        status: "pending",
        requestedByUserId,
      },
    ],
  };
  type Row = ReturnType<typeof row>;
  type Run = { id: string; trigger: string };

  function mockDb(rows: Row[], runs: Run[] = []) {
    type Q = {
      where: {
        threadId: string;
        role?: string;
        seq?: { gt?: number; lte?: number };
        runId?: { in: string[] };
        blocks?: { array_contains?: Array<{ kind?: string }> };
      };
      orderBy?: { seq: "asc" | "desc" };
      take?: number;
    };
    const findMany = vi.fn(async ({ where, orderBy, take }: Q) => {
      let out = rows.filter((r) => r.threadId === where.threadId);
      if (where.role !== undefined) out = out.filter((r) => r.role === where.role);
      if (where.runId?.in) out = out.filter((r) => r.runId && where.runId!.in.includes(r.runId));
      if (where.seq?.gt !== undefined) out = out.filter((r) => r.seq > where.seq!.gt!);
      if (where.seq?.lte !== undefined) out = out.filter((r) => r.seq <= where.seq!.lte!);
      if (where.blocks?.array_contains) {
        const wanted = where.blocks.array_contains;
        out = out.filter(
          (r) =>
            Array.isArray(r.blocks) &&
            wanted.every((needle) =>
              (r.blocks as Array<Record<string, unknown>>).some((block) =>
                Object.entries(needle).every(([key, value]) => block?.[key] === value),
              ),
            ),
        );
      }
      if (orderBy) out.sort((a, b) => (orderBy.seq === "asc" ? a.seq - b.seq : b.seq - a.seq));
      return take === undefined ? out : out.slice(0, take);
    });
    const runMany = vi.fn(
      async ({ where }: { where: { id: { in: string[] }; trigger: { in: string[] } } }) =>
        runs.filter((r) => where.id.in.includes(r.id) && where.trigger.in.includes(r.trigger)),
    );
    const userMany = vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
      users.filter((u) => where.id.in.includes(u.id)),
    );
    return {
      findMany,
      prisma: {
        message: { findMany },
        run: { findMany: runMany },
        user: { findMany: userMany },
      } as unknown as PrismaClient,
    };
  }
  const summary = (rows: Row[], readSeq: number, runs: Run[] = [], signal?: AbortSignal) =>
    findFirstUnreadMessageId(mockDb(rows, runs).prisma, "t1", readSeq, "u1", { signal });

  it("filters hidden rows, cross-batch peer work, child_bot folds, early stops, and truncation", async () => {
    const u0 = row(0, { role: "user", authorUserId: "u1" });
    const filtered = [
      u0,
      row(1, { role: "user", blocks: [{ kind: "delivery" }] }),
      row(2, { runId: "rp", blocks: blk.step }),
      row(3, { blocks: blk.sent() }),
      row(4, { role: "user", blocks: blk.recv() }),
      row(5, { runId: "bg" }),
      row(6, { role: "user", authorUserId: "u1" }),
      row(7, {
        role: "user",
        authorUserId: "u2",
        replyToMessageId: "m0",
        blocks: [{ kind: "text", text: "👍" }],
      }),
      row(8, { blocks: [{ kind: "import_setup", items: [], undone: true }] }),
      row(9, {
        blocks: [
          {
            kind: "choice",
            question: "Q",
            options: [{ id: "a", letter: "A", label: "A" }],
            answerId: "_dismissed",
          },
        ],
      }),
      row(10, { role: "user", authorUserId: "deleted" }),
      row(11, { role: "user", authorUserId: "u2" }),
    ];
    expect(
      await summary(filtered, 0, [
        { id: "rp", trigger: "bot_message" },
        { id: "bg", trigger: "tickets" },
      ]),
    ).toBe("m11");

    const peerRows = [
      u0,
      row(1, { role: "user", runId: "rp1", blocks: blk.recv("request") }),
      row(2, { role: "user", authorUserId: "u1" }),
      row(3, { runId: "rp1" }),
      row(4, { role: "user", runId: "rp2", blocks: blk.recv("question") }),
      row(5, { runId: "rp2" }),
      row(6, { runId: "rp2", blocks: [{ kind: "text", text: "Inline", peerInline: true }] }),
    ];
    expect(
      await summary(peerRows, 2, [
        { id: "rp1", trigger: "bot_message" },
        { id: "rp2", trigger: "bot_message" },
      ]),
    ).toBe("m6");

    const ask = [{ kind: "ask", text: "?" }];
    expect(await summary([u0, row(1, { blocks: blk.child }), row(2)], 0)).toBe("m2");
    expect(await summary([u0, row(1, { blocks: blk.child })], 0)).toBe("m1");
    expect(
      await summary(
        [
          u0,
          row(1, { blocks: blk.child }),
          row(2, { blocks: ask }),
          row(3, { role: "user", authorUserId: "u2" }),
        ],
        0,
      ),
    ).toBe("m1");
    expect(
      await summary([u0, row(1, { blocks: blk.child }), row(2, { blocks: ask }), row(3)], 0),
    ).toBe("m2");
    expect(await summary([row(0, { blocks: blk.child }), row(1)], 0)).toBeNull();
    // Cross-boundary child_bot folds across an unread non-prose ask into the following prose.
    expect(
      await summary([row(0, { blocks: blk.child }), row(1, { blocks: ask }), row(2)], 0),
    ).toBeNull();

    const many = mockDb([u0, ...Array.from({ length: 160 }, (_, i) => row(i + 1))]);
    expect(await findFirstUnreadMessageId(many.prisma, "t1", 0, "u1")).toBe("m1");
    expect(many.findMany).toHaveBeenCalledTimes(2);
    expect([await summary([row(0)], -1), await summary([u0, row(1)], -1)]).toEqual([null, "m1"]);
    const hidden = [
      u0,
      ...Array.from({ length: 1_200 }, (_, i) => row(i + 1, { blocks: blk.step })),
    ];
    expect([await summary(hidden, 0), await summary([...hidden, row(1_201)], 1_200)]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("skips foreign app_connect cards in both forward and earlier-visible scans while keeping viewer cards", async () => {
    const u0 = row(0, { role: "user", authorUserId: "u1" });
    // Foreign app_connect after readSeq is skipped; viewer's own app_connect is returned.
    expect(await summary([u0, row(1, { blocks: blk.appConnect("u2") }), row(2)], 0)).toBe("m2");
    expect(await summary([u0, row(1, { blocks: blk.appConnect("u1") }), row(2)], 0)).toBe("m1");
    // Only a foreign app_connect before readSeq does not count as an earlier visible message.
    expect(await summary([row(0, { blocks: blk.appConnect("u2") }), row(1)], 0)).toBeNull();
    expect(await summary([row(0, { blocks: blk.appConnect("u1") }), row(1)], 0)).toBe("m1");
  });

  it("returns markUnread peer receipts while skipping silent receipts inside and outside peer runs", async () => {
    const u0 = row(0, { role: "user", authorUserId: "u1" });
    const runs = [{ id: "rp", trigger: "bot_message" }];
    // Silent sent/received skipped; markUnread received returned.
    expect(
      await summary(
        [
          u0,
          row(1, { runId: "rp", blocks: blk.sent() }),
          row(2, { role: "user", runId: "rp", blocks: blk.recv("request") }),
          row(3, { runId: "rp" }),
          row(4, { role: "user", blocks: blk.recv("result", true) }),
        ],
        0,
        runs,
      ),
    ).toBe("m4");
    // markUnread sent inside peer run survives filtering and is returned.
    expect(
      await summary(
        [
          u0,
          row(1, { role: "user", runId: "rp", blocks: blk.recv("request") }),
          row(2, { runId: "rp", blocks: blk.sent(true) }),
          row(3, { runId: "rp" }),
        ],
        0,
        runs,
      ),
    ).toBe("m2");
  });

  it("returns undefined immediately and stops issuing queries when signal aborts", async () => {
    const u0 = row(0, { role: "user", authorUserId: "u1" });
    const rows = [u0, ...Array.from({ length: 120 }, (_, i) => row(i + 1, { blocks: blk.step }))];

    // Pre-aborted signal issues zero queries.
    const preAborted = mockDb(rows);
    expect(
      await findFirstUnreadMessageId(preAborted.prisma, "t1", 0, "u1", {
        signal: AbortSignal.abort(),
      }),
    ).toBeUndefined();
    expect(preAborted.findMany).not.toHaveBeenCalled();

    // Aborting during the first batch stops before querying the second batch.
    const controller = new AbortController();
    const midAbort = mockDb(rows);
    midAbort.findMany.mockImplementationOnce(async () => {
      controller.abort();
      return rows.slice(1, 51);
    });
    expect(
      await findFirstUnreadMessageId(midAbort.prisma, "t1", 0, "u1", { signal: controller.signal }),
    ).toBeUndefined();
    expect(midAbort.findMany).toHaveBeenCalledTimes(1);
  });

  it("paginates peer-marker lookback with bounded batches, degrades to undefined over budget, and honors abort", async () => {
    const u0 = row(0, { role: "user", authorUserId: "u1" });
    const runs = [{ id: "rp", trigger: "bot_message" }];
    const unreadableMarker = (seq: number) =>
      row(seq, {
        role: "user",
        runId: "rp",
        blocks: [...blk.recv("request"), ...blk.appConnect("u2")],
      });

    // Paginates across batches while skipping markers blocked by canReadThreadBlocks.
    const paginatedRows = [
      u0,
      ...Array.from({ length: 60 }, (_, i) => unreadableMarker(i + 1)),
      row(61, { role: "user", runId: "rp", blocks: blk.recv("request") }),
      row(62, { runId: "rp" }),
      row(63),
    ];
    const paginated = mockDb(paginatedRows, runs);
    expect(await findFirstUnreadMessageId(paginated.prisma, "t1", 61, "u1")).toBe("m63");
    expect(paginated.findMany.mock.calls.every(([query]) => query.take === 50)).toBe(true);

    // Exceeding the bounded lookback budget degrades cleanly to undefined.
    const overBudgetRows = [
      u0,
      ...Array.from({ length: 1_050 }, (_, i) => unreadableMarker(i + 1)),
      row(1_051, { runId: "rp" }),
      row(1_052),
    ];
    const overBudget = mockDb(overBudgetRows, runs);
    expect(await findFirstUnreadMessageId(overBudget.prisma, "t1", 1_050, "u1")).toBeUndefined();
    expect(overBudget.findMany).toHaveBeenCalledTimes(21);
    expect(overBudget.findMany.mock.calls.every(([query]) => query.take === 50)).toBe(true);

    // Aborting during a lookback batch stops before issuing the next batch.
    const controller = new AbortController();
    const aborted = mockDb(paginatedRows, runs);
    const defaultImpl = aborted.findMany.getMockImplementation()!;
    let calls = 0;
    aborted.findMany.mockImplementation(async (query) => {
      calls += 1;
      const result = await defaultImpl(query);
      if (calls === 2) controller.abort();
      return result;
    });
    expect(
      await findFirstUnreadMessageId(aborted.prisma, "t1", 61, "u1", { signal: controller.signal }),
    ).toBeUndefined();
    expect(aborted.findMany).toHaveBeenCalledTimes(2);
  });

  it("matches full client transcript unreadDividerMessageId across randomized threads", async () => {
    const kinds =
      "bot bot bot me other del react deliv step child childArch sent sentUnread recvUnread appOther appOwn pw relay bg bgAsk".split(
        " ",
      );
    const mk = (k: string, seq: number, runId: string | null, lastVis?: string): Row => {
      if (k === "me") return row(seq, { role: "user", authorUserId: "u1" });
      if (k === "other") return row(seq, { role: "user", authorUserId: "u2" });
      if (k === "del") return row(seq, { role: "user", authorUserId: "deleted" });
      if (k === "react" && lastVis)
        return row(seq, {
          role: "user",
          authorUserId: "u2",
          replyToMessageId: lastVis,
          blocks: [{ kind: "text", text: "👍" }],
        });
      if (k === "deliv") return row(seq, { role: "user", blocks: [{ kind: "delivery" }] });
      if (k === "step") return row(seq, { blocks: blk.step });
      if (k === "child") return row(seq, { blocks: blk.child });
      if (k === "childArch") return row(seq, { blocks: blk.childArchived });
      if (k === "sent") return row(seq, { blocks: blk.sent() });
      if (k === "sentUnread") return row(seq, { blocks: blk.sent(true) });
      if (k === "recvUnread") return row(seq, { role: "user", blocks: blk.recv("result", true) });
      if (k === "appOther") return row(seq, { blocks: blk.appConnect("u2") });
      if (k === "appOwn") return row(seq, { blocks: blk.appConnect("u1") });
      if (k === "bgAsk") return row(seq, { runId, blocks: [{ kind: "ask", text: "Ask" }] });
      return row(seq, { runId });
    };
    let seed = 8062;
    const next = (max: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % max;
    };
    const keepPeer = (b: MessageBlock) =>
      b.kind === "bot_message_sent" ||
      b.kind === "bot_message_received" ||
      b.kind === "ask" ||
      isPeerReplyBlock(b) ||
      b.kind === "app";
    for (let trial = 0; trial < 100; trial += 1) {
      const len = 1 + next(120);
      const rows: Row[] = [];
      const runs: Run[] = [];
      let seq = 0;
      let lastVis: string | undefined;
      for (let i = 0; i < len; i += 1) {
        const k = kinds[next(kinds.length)]!;
        if (k === "pw" || k === "relay") {
          const runId = `r-${seq}`;
          runs.push({ id: runId, trigger: "bot_message" });
          rows.push(
            row(seq, {
              role: "user",
              runId,
              blocks: blk.recv(k === "pw" ? "request" : "result"),
            }),
          );
          lastVis = `m${seq++}`;
          rows.push(row(seq, { runId }));
          if (k === "relay") lastVis = `m${seq}`;
          seq += 1;
          continue;
        }
        const runId = k === "bg" || k === "bgAsk" ? `bg-${seq}` : null;
        if (runId) runs.push({ id: runId, trigger: "tickets" });
        const r = mk(k, seq, runId, lastVis);
        rows.push(r);
        if (
          canReadThreadBlocks(r.blocks, "u1") &&
          hasVisibleMessageContent({ blocks: r.blocks as MessageBlock[] }) &&
          k !== "react" &&
          k !== "bg"
        )
          lastVis = r.id;
        seq += 1;
      }
      const readSeq = Math.min(next(40) - 1, seq - 1);
      const firstId = await summary(rows, readSeq, runs);
      const knownPeerRunIds = runs.filter((r) => r.trigger === "bot_message").map((r) => r.id);
      const backgroundRunIds = runs.filter((r) => r.trigger === "tickets").map((r) => r.id);
      const clientBase = rows
        .filter((r) => canReadThreadBlocks(r.blocks, "u1"))
        .filter(
          (r) =>
            !r.runId ||
            (r.blocks as MessageBlock[]).some(
              backgroundRunIds.includes(r.runId) ? isBackgroundInputBlock : keepPeer,
            ),
        )
        .map((r) => ({
          id: r.id,
          seq: r.seq,
          role: r.role,
          botId: r.botId ?? undefined,
          runId: r.runId ?? undefined,
          replyToMessageId: r.replyToMessageId ?? undefined,
          replyQuotes: (r.replyQuotes as ReplyQuote[] | null) ?? undefined,
          author: users.find((u) => u.id === r.authorUserId),
          blocks: r.blocks as MessageBlock[],
        }));
      const peer = foldPeerReplies(clientBase, {
        includePeerReceipts: true,
        knownPeerRunIds,
        backgroundRunIds,
      });
      const vis = projectMessageReactions(
        projectBotMentions(peer.messages).visibleMessages,
      ).visibleMessages.filter((m) => hasVisibleMessageContent(m, false));
      const ex = peerExchangeLines({ ...peer, messages: vis });
      expect(firstId ?? null).toBe(
        unreadDividerMessageId(
          vis.filter((m) => !ex.lineOf.has(m.id) || ex.lines.has(m.id)),
          readSeq,
          null,
          "u1",
        ),
      );
    }
  });
});
