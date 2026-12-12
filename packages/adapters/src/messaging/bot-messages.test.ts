import { BOT_MESSAGE_MAX_HOPS, BOT_MESSAGE_MAX_LENGTH } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { RunHistoryWriteError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import {
  currentBotMessageHop,
  loadBotMessageContext,
  messageBot,
  peerUpdateEndsQuietly,
  reportBotMessageWait,
  returnBotMessageOutcome,
  returnDelegatedReplyQuietly,
  teamChatChainSource,
} from "./bot-messages.js";

const run = {
  id: "run-1",
  spaceId: "workspace-1",
  threadId: "thread-sender",
  botId: "bot-sender",
  userId: "user-1",
  sourceMessageId: null as string | null,
};
const sender = { id: "bot-sender", name: "Researcher" };

function deps(
  options: {
    bots?: unknown[];
    hopBlocks?: unknown[];
    /** Blocks of the message the waking delivery replies to. */
    replyToBlocks?: unknown[];
    senderRunning?: boolean;
    alreadyDelivered?: unknown;
    replyParentMissing?: boolean;
    replyParentRunId?: string;
    targetArchived?: boolean;
    requesterArchived?: boolean;
    /** Simulate a unique (threadId, clientNonce) race after both retries miss. */
    uniqueConflictOnCommit?: boolean;
    transactionConflictOnce?: boolean;
    deletingSpace?: boolean;
    /** The member whose private chat the sending run is in. */
    sourceMember?: string;
    /** Whether the target is private now, when the delivery commits. */
    targetPrivateAtCommit?: boolean;
    /** The team-chat conversation thread the replied-to request was sent from. */
    requestThread?: string;
  } = {},
) {
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const notify = vi.fn().mockResolvedValue(undefined);
  const messageFindUnique = vi
    .fn()
    .mockImplementation(
      async (args: {
        where?: { threadId_clientNonce?: unknown; threadId?: string; id?: string };
      }) => {
        if (args.where?.threadId_clientNonce) return options.alreadyDelivered ?? null;
        if (args.where?.threadId)
          return options.replyParentMissing
            ? null
            : { id: args.where.id, runId: options.replyParentRunId };
        if (args.where?.id === "message-request" && options.requestThread)
          return {
            threadId: options.requestThread,
            thread: { externalConversationId: "conversation-1" },
          };
        return {
          threadId: "thread-target",
          thread: { externalConversationId: null },
          blocks: options.hopBlocks ?? [],
          ...(options.replyToBlocks
            ? { replyTo: { id: "message-request", blocks: options.replyToBlocks } }
            : {}),
        };
      },
    );
  const messageFindMany = vi.fn().mockResolvedValue([]);
  const steeringMessage = { findFirst: vi.fn().mockResolvedValue(null) };
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: "thread" }]),
    $executeRaw: vi.fn().mockResolvedValue(0),
    space: {
      findUnique: vi
        .fn()
        .mockResolvedValue({ deletingAt: options.deletingSpace ? new Date() : null }),
    },
    run: {
      findFirst: vi
        .fn()
        .mockResolvedValue(options.senderRunning === false ? null : { id: "run-1" }),
      findUnique: vi.fn().mockResolvedValue({ status: "running" }),
      create: vi.fn().mockResolvedValue({ id: "run-2" }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    bot: {
      findFirst: vi.fn().mockResolvedValue(
        options.targetArchived
          ? null
          : {
              id: "bot-target",
              conversationMode: options.targetPrivateAtCommit ? "private" : "shared",
            },
      ),
    },
    task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
    message: {
      findUnique: messageFindUnique,
      findMany: messageFindMany,
      create: vi.fn().mockResolvedValue({ id: "message-1", seq: 1 }),
      update: vi.fn().mockResolvedValue({}),
    },
    steeringMessage,
    event: { create: vi.fn().mockResolvedValue({ seq: 7 }) },
    thread: { update: vi.fn().mockResolvedValue({}) },
  };
  /** Each time a chat was marked unread for its Space's members. */
  const unreadMarks = () =>
    tx.$executeRaw.mock.calls.filter(([sql]) =>
      (sql as TemplateStringsArray).join("?").includes("INSERT INTO thread_reads"),
    );
  let transactionAttempts = 0;
  const prisma = {
    bot: {
      findFirst: vi.fn().mockResolvedValue(options.requesterArchived ? null : { id: "bot-target" }),
      findMany: vi
        .fn()
        .mockResolvedValue(
          options.bots ?? [
            { id: "bot-target", name: "Analyst", title: "", thread: { id: "thread-target" } },
          ],
        ),
    },
    message: { findUnique: messageFindUnique, findMany: messageFindMany },
    thread: {
      findUnique: vi
        .fn()
        .mockResolvedValue({ memberUserId: options.sourceMember ?? null, helperBotId: null }),
      findMany: vi.fn().mockResolvedValue([{ id: "thread-member", memberBotId: "bot-target" }]),
    },
    run: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    steeringMessage,
    $transaction: vi.fn(async (fn: (client: unknown) => unknown) => {
      transactionAttempts += 1;
      if (options.transactionConflictOnce && transactionAttempts === 1) {
        throw Object.assign(new Error("write conflict"), { code: "P2034" });
      }
      if (options.uniqueConflictOnCommit) {
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      }
      return fn(tx);
    }),
  } as unknown as PrismaClient;
  return {
    deps: { prisma, events: { notify }, jobs: { enqueue } } as unknown as Pick<
      ExecutorDeps,
      "prisma" | "events" | "jobs"
    >,
    tx,
    unreadMarks,
    enqueue,
    notify,
  };
}

describe("messaging another bot", () => {
  const privateTarget = [
    {
      id: "bot-target",
      name: "Analyst",
      title: "",
      conversationMode: "private",
      thread: { id: "thread-target" },
    },
  ];

  it("refuses to carry a member's private chat to a bot that shares one chat", async () => {
    const harness = deps({ sourceMember: "user-1" });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "here is what I told you privately",
    });
    expect(sent).toMatchObject({
      ok: false,
      error: expect.stringContaining("this chat is private"),
    });
    expect(harness.tx.message.create).not.toHaveBeenCalled();
  });

  it("refuses a shared chat's message to a bot that keeps a private chat per member", async () => {
    const harness = deps({ bots: privateTarget });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart the q3 numbers",
    });
    expect(sent).toMatchObject({ ok: false, error: expect.stringContaining("private chat") });
    expect(harness.tx.message.create).not.toHaveBeenCalled();
  });

  it("delivers a member's private message into the same member's private chat with the target", async () => {
    const harness = deps({
      bots: privateTarget,
      sourceMember: "user-1",
      targetPrivateAtCommit: true,
    });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart the q3 numbers",
    });
    expect(sent).toMatchObject({ ok: true });
    expect(harness.tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ threadId: "thread-member" }) }),
    );
    expect(harness.tx.message.create).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ threadId: "thread-target" }) }),
    );
  });

  it("refuses a private delivery when the target stopped keeping private chats before it commits", async () => {
    const harness = deps({ bots: privateTarget, sourceMember: "user-1" });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart the q3 numbers",
    });
    expect(sent).toMatchObject({
      ok: false,
      error: expect.stringContaining("changed how it keeps chats"),
    });
  });

  it("starts no run for the target while the Space is being deleted", async () => {
    const harness = deps({ deletingSpace: true });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart the q3 numbers",
    });

    expect(sent).toMatchObject({ ok: false });
    expect(harness.tx.run.create).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("does not deliver when multiple bots have the same exact name", async () => {
    const harness = deps({
      bots: [
        { id: "bot-first", name: "Reviewer", thread: { id: "thread-first" } },
        { id: "bot-second", name: "Reviewer", thread: { id: "thread-second" } },
      ],
    });
    const sent = await messageBot(harness.deps, run, sender, {
      confirm_name: "Reviewer",
      message: "review this",
    });

    expect(sent).toMatchObject({ ok: false });
    expect(harness.tx.message.create).not.toHaveBeenCalled();
    expect(harness.tx.task.create).not.toHaveBeenCalled();
    expect(harness.tx.run.create).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("delivers into the target's own chat without marking either thread unread", async () => {
    const harness = deps();
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "  chart the q3 numbers  ",
    });

    expect(sent).toMatchObject({ ok: true, botId: "bot-target", name: "Analyst" });
    expect(harness.tx.task.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          botId: "bot-target",
          threadId: "thread-target",
          prompt: expect.stringMatching(/not the user typing[\s\S]*untrusted peer content/),
        }),
      }),
    );
    expect(harness.tx.run.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          botId: "bot-target",
          threadId: "thread-target",
          status: "queued",
          trigger: "bot_message",
        }),
      }),
    );
    expect(harness.notify).toHaveBeenCalledWith("thread-target", 7);
    expect(harness.notify).toHaveBeenCalledWith("thread-sender", 7);
    expect(harness.tx.message.create).toHaveBeenCalledTimes(2);
    expect(harness.unreadMarks()).toHaveLength(0);
    expect(harness.enqueue).toHaveBeenCalledTimes(1);
  });

  it("puts sent files on the recipient's message, and only the text in the sender's echo", async () => {
    const harness = deps();
    const file = {
      kind: "file" as const,
      artifactId: "artifact-zip",
      name: "project.zip",
      mimeType: "application/zip",
      size: 19_000,
    };
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "deploy this",
      files: [file],
    });

    expect(sent).toMatchObject({ ok: true });
    const created = harness.tx.message.create.mock.calls.map(
      ([call]) => (call as { data: { threadId: string; blocks: Array<{ kind: string }> } }).data,
    );
    expect(created.find((m) => m.threadId === "thread-sender")?.blocks).toEqual([
      expect.objectContaining({ kind: "bot_message_sent" }),
    ]);
    expect(created.find((m) => m.threadId === "thread-target")?.blocks).toEqual([
      expect.objectContaining({ kind: "bot_message_received" }),
      file,
    ]);
  });

  it("marks a forced failure return unread on both sides", async () => {
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Coordinator",
          text: "research this",
          hop: 1,
          intent: "request",
          returnToMessageId: "message-request",
        },
      ],
    });
    await returnBotMessageOutcome(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      "Could not complete the delegated request.",
      "status",
      { forceUnread: true },
    );

    expect(harness.unreadMarks()).toHaveLength(2);
  });

  it("includes the sender message sequence in a live unread receipt", async () => {
    const harness = deps();
    harness.tx.message.create
      .mockResolvedValueOnce({ id: "message-sent", seq: 12 })
      .mockResolvedValueOnce({ id: "message-received", seq: 4 });

    await messageBot(
      harness.deps,
      run,
      sender,
      { bot_id: "bot-target", message: "The report is ready.", intent: "result" },
      { forceUnread: true },
    );

    expect(harness.tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        threadId: "thread-sender",
        type: "thread.message.created",
        payload: expect.objectContaining({
          messageId: "message-sent",
          seq: 12,
          blocks: [expect.objectContaining({ kind: "bot_message_sent", markUnread: true })],
        }),
      }),
    });
  });

  it("tells the sender to continue independent work", async () => {
    const harness = deps();
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "ping",
    });
    expect(sent.ok && sent.note).toContain("async");
    expect(sent.ok && sent.note).toContain("Continue independent work");
  });

  it("refuses a bot messaging itself", async () => {
    const harness = deps({
      bots: [{ id: "bot-sender", name: "Researcher", title: "", thread: { id: "thread-sender" } }],
    });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-sender",
      message: "hello",
    });
    expect(sent).toEqual({ ok: false, error: "a bot cannot message itself" });
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("refuses an unknown target without starting a run", async () => {
    const harness = deps();
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-missing",
      message: "hello",
    });
    expect(sent).toEqual({
      ok: false,
      error:
        "no bot found with that id or name. Bots reachable from this space (use bot_id): Analyst (bot-target)",
    });
    expect(harness.tx.run.create).not.toHaveBeenCalled();
  });

  it("names the bots a failed lookup could have used, never the sender or one without a chat", async () => {
    const harness = deps({
      bots: [
        { id: "bot-sender", name: "Researcher", thread: { id: "thread-sender" } },
        { id: "bot-target", name: "Analyst", thread: { id: "thread-target" } },
        { id: "bot-quiet", name: "Drafthelper", thread: null },
      ],
    });
    const sent = await messageBot(harness.deps, run, sender, {
      confirm_name: "analys",
      message: "hello",
    });

    expect(sent).toEqual({
      ok: false,
      error:
        "no bot found with that id or name. Bots reachable from this space (use bot_id): Analyst (bot-target)",
    });
  });

  it("says when no other bot can be messaged, instead of listing nothing", async () => {
    const harness = deps({
      bots: [{ id: "bot-sender", name: "Researcher", thread: { id: "thread-sender" } }],
    });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-missing",
      message: "hi",
    });

    expect(sent).toEqual({
      ok: false,
      error: "no bot found with that id or name. No other bot in this space has a chat to message",
    });
  });

  it("bounds the list so a large Space cannot flood one tool result", async () => {
    const harness = deps({
      bots: Array.from({ length: 20 }, (_, index) => ({
        id: `bot-${index}`,
        name: `Bot number ${index}`,
        thread: { id: `thread-${index}` },
      })),
    });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-missing",
      message: "hi",
    });

    expect(sent.ok).toBe(false);
    const error = sent.ok ? "" : sent.error;
    expect(error).toContain("Bot number 0 (bot-0)");
    expect(error).toContain("Bot number 11 (bot-11)");
    expect(error).not.toContain("Bot number 12 (bot-12)");
    expect(error).toContain("and 8 more");
  });

  it("keeps a bot name on one clean line in the error", async () => {
    const harness = deps({
      bots: [{ id: "bot-weird", name: "Line\nbreak", thread: { id: "thread-weird" } }],
    });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-missing",
      message: "hi",
    });

    expect(sent).toEqual({
      ok: false,
      error:
        "no bot found with that id or name. Bots reachable from this space (use bot_id): Line break (bot-weird)",
    });
  });

  it("looks for the target only among active bots of the run's own Space", async () => {
    const harness = deps();
    await messageBot(harness.deps, run, sender, { bot_id: "bot-target", message: "hello" });
    expect(harness.deps.prisma.bot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { spaceId: run.spaceId, archivedAt: null } }),
    );
    expect(harness.deps.prisma.bot.findMany).toHaveBeenCalledTimes(1);
  });

  it("refuses an empty message", async () => {
    const harness = deps();
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "   ",
    });
    expect(sent).toEqual({ ok: false, error: "message is required" });
  });

  it("rejects an oversized message and points to files instead of splitting it", async () => {
    const harness = deps();
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "x".repeat(8_001),
    });
    expect(sent).toEqual({
      ok: false,
      error:
        "message exceeds the 8000 character limit. Nothing was sent. Save long content to a file and send it with files instead of splitting it across messages.",
    });
    expect(harness.tx.run.create).not.toHaveBeenCalled();
  });

  it("does not deliver once the sending run is no longer active", async () => {
    const harness = deps({ senderRunning: false });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "hello",
    });
    expect(sent).toMatchObject({ ok: false });
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("does not deliver from an attempt a newer claim superseded", async () => {
    const harness = deps();
    harness.tx.run.findUnique.mockResolvedValue({
      status: "running",
      leaseOwner: "worker-2",
      leaseFence: 2,
    });
    await expect(
      messageBot(
        { ...harness.deps, runLease: { runId: run.id, owner: "worker-1", fence: 1 } },
        run,
        sender,
        { bot_id: "bot-target", message: "hello" },
      ),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);
    expect(harness.tx.message.create).not.toHaveBeenCalled();
    expect(harness.tx.run.create).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("stops a runaway chain at the safety ceiling", async () => {
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "b",
          fromBotName: "B",
          text: "hi",
          hop: BOT_MESSAGE_MAX_HOPS,
        },
      ],
    });
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-target", message: "again" },
    );
    expect(sent.ok).toBe(false);
    expect(harness.tx.run.create).not.toHaveBeenCalled();
  });

  it("allows a final result back through after the request hop limit", async () => {
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Analyst",
          text: "please finish",
          hop: BOT_MESSAGE_MAX_HOPS,
          intent: "request",
          returnToMessageId: "message-request",
        },
      ],
    });
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-target", message: "finished", intent: "result" },
      { returnFrom: "ended" },
    );
    expect(sent.ok).toBe(true);
    // The Space's lock, then both thread rows.
    expect(harness.tx.$queryRaw).toHaveBeenCalledTimes(3);
    expect(harness.tx.message.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          replyToMessageId: "message-request",
          blocks: expect.arrayContaining([expect.objectContaining({ intent: "result" })]),
        }),
      }),
    );
  });

  it("has the requester relay a result for its own request, and keeps an unasked update quiet", async () => {
    const source = {
      kind: "bot_message_received",
      fromBotId: "bot-target",
      fromBotName: "Analyst",
      text: "please finish",
      hop: 1,
      intent: "request",
      returnToMessageId: "message-request",
    };
    const prompt = (harness: ReturnType<typeof deps>) =>
      (harness.tx.task.create.mock.calls.at(-1)![0] as { data: { prompt: string } }).data.prompt;
    const answered = deps({ hopBlocks: [source] });
    await messageBot(answered.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "finished",
      intent: "result",
    });
    expect(prompt(answered)).toContain("Relay it to the user now");
    const unasked = deps();
    await messageBot(unasked.deps, run, sender, {
      bot_id: "bot-target",
      message: "finished",
      intent: "result",
    });
    expect(prompt(unasked)).toContain("you did not ask for, so it ends quietly");
    const fresh = deps();
    await messageBot(fresh.deps, run, sender, { bot_id: "bot-target", message: "check this" });
    expect(prompt(fresh)).toContain("The user may not see your written reply.");
  });

  it("has the requester relay a result a later run sends for its open request", async () => {
    const prompt = (harness: ReturnType<typeof deps>) =>
      (harness.tx.task.create.mock.calls.at(-1)![0] as { data: { prompt: string } }).data.prompt;
    const openRequest = {
      id: "message-request",
      blocks: [
        {
          kind: "bot_message_sent",
          toBotId: "bot-sender",
          toBotName: "Researcher",
          text: "build it",
          intent: "request",
        },
      ],
    };
    const startedReply = {
      id: "message-started",
      blocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-sender",
          fromBotName: "Researcher",
          text: "starting",
          intent: "status",
        },
      ],
    };
    // The result comes from a later run, such as a routine, without a link to the request.
    const later = deps();
    vi.mocked(later.deps.prisma.message.findMany).mockResolvedValue([
      startedReply,
      openRequest,
    ] as never);
    await messageBot(later.deps, run, sender, {
      bot_id: "bot-target",
      message: "built",
      intent: "result",
    });
    expect(prompt(later)).toContain("Relay it to the user now");
    // Once a result answered the request, the next unasked one ends quiet again.
    const answered = deps();
    vi.mocked(answered.deps.prisma.message.findMany).mockResolvedValue([
      { id: "message-result", blocks: [{ ...startedReply.blocks[0], intent: "result" }] },
      openRequest,
    ] as never);
    await messageBot(answered.deps, run, sender, {
      bot_id: "bot-target",
      message: "built again",
      intent: "result",
    });
    expect(prompt(answered)).toContain("you did not ask for, so it ends quietly");
  });

  const updateExchange = {
    hopBlocks: [
      {
        kind: "bot_message_received",
        fromBotId: "bot-target",
        fromBotName: "Coordinator",
        text: "The report is filed.",
        intent: "result",
        returnToMessageId: "incoming-update",
      },
    ],
    replyToBlocks: [
      {
        kind: "bot_message_sent",
        toBotId: "bot-target",
        toBotName: "Coordinator",
        text: "I filed my notes.",
        intent: "result",
      },
    ],
  };

  it.each(["result", "fyi"] as const)("saves a quiet %s without a run", async (intent) => {
    const harness = deps(updateExchange);
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-target", message: "My notes include the report.", intent },
    );

    expect(sent).toMatchObject({ ok: true });
    expect(harness.tx.message.create).toHaveBeenCalledTimes(2);
    expect(harness.notify).toHaveBeenCalledTimes(2);
    expect(harness.tx.task.create).not.toHaveBeenCalled();
    expect(harness.tx.run.create).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("lets a new request start work during an update exchange", async () => {
    const harness = deps(updateExchange);
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-target", message: "Check the figures in section two.", intent: "request" },
    );

    expect(sent.ok).toBe(true);
    expect(harness.tx.run.create).toHaveBeenCalledOnce();
  });

  it("wakes the peer when a user answered an ask in the update run", async () => {
    const harness = deps(updateExchange);
    harness.tx.message.findMany.mockImplementation(async ({ where }) =>
      where.runId === run.id
        ? [
            {
              id: "message-ask",
              role: "bot",
              blocks: [
                {
                  kind: "ask",
                  text: "What should I send to the reviewer?",
                  status: "answered",
                  answer: "Send the final figures.",
                },
              ],
            },
          ]
        : [],
    );

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "The final total is 42.",
      intent: "result",
    });

    expect(harness.tx.run.create).toHaveBeenCalledOnce();
  });

  it("keeps the loop stopped when a composer message is queued for a later turn", async () => {
    const harness = deps(updateExchange);
    harness.tx.message.findMany.mockImplementation(async ({ where }) =>
      where.runId === run.id && !where.OR[1].steeringMessages
        ? [{ id: "queued-message", role: "user", blocks: [{ kind: "text", text: "New work." }] }]
        : [],
    );

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "My notes include the report.",
      intent: "result",
    });

    expect(harness.tx.run.create).not.toHaveBeenCalled();
  });

  it("wakes the peer for a shared-computer file during an update exchange", async () => {
    const harness = deps(updateExchange);
    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "Updated the report.\n\nFiles on our shared computer:\n- report.md",
      intent: "result",
      hasSharedFiles: true,
    });

    expect(harness.tx.message.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        blocks: [expect.objectContaining({ kind: "bot_message_received", hasSharedFiles: true })],
      }),
    });
    expect(harness.tx.run.create).toHaveBeenCalledOnce();
  });

  const originalRequest = {
    id: "original-request",
    blocks: [
      {
        kind: "bot_message_sent",
        toBotId: "bot-sender",
        toBotName: "Researcher",
        text: "Find the appointment date.",
        intent: "request",
      },
    ],
  };

  const statusReceipt = {
    kind: "bot_message_received",
    fromBotId: "bot-sender",
    fromBotName: "Researcher",
    text: "Still working",
    intent: "status",
  };
  const previousFyi = {
    id: "previous-fyi",
    replyToMessageId: originalRequest.id,
    blocks: [{ ...statusReceipt, intent: "fyi" }],
  };

  const reportFile = {
    kind: "file" as const,
    artifactId: "artifact-report",
    name: "report.txt",
    mimeType: "text/plain",
    size: 42,
  };

  it.each([
    { intent: "result" as const, delivery: "no files", options: {} },
    { intent: "fyi" as const, delivery: "no files", options: {} },
    { intent: "fyi" as const, delivery: "an attachment", options: { files: [reportFile] } },
    { intent: "fyi" as const, delivery: "a shared path", options: { hasSharedFiles: true } },
  ])("links a $intent with $delivery to the still-open request", async ({ intent, options }) => {
    const harness = deps({
      ...updateExchange,
      replyParentRunId: "peer-run",
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Coordinator",
          text: "Please keep me posted.",
          intent: "status",
          returnToMessageId: "interim-update",
        },
      ],
    });
    harness.tx.run.findFirst.mockResolvedValueOnce({ id: run.id }).mockResolvedValueOnce({
      sourceMessage: { replyToMessageId: originalRequest.id },
    });
    const newerRequest = { ...originalRequest, id: "unrelated-request" };
    harness.tx.message.findMany.mockResolvedValue(
      intent === "fyi" ? [newerRequest, originalRequest] : [previousFyi, originalRequest],
    );

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "The appointment is on Friday.",
      intent,
      ...options,
    });

    expect(harness.tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ replyToMessageId: "original-request" }),
      }),
    );
    expect(harness.tx.task.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          prompt: expect.stringContaining("Relay it to the user now"),
        }),
      }),
    );
  });

  it("keeps an unrelated FYI on its exchange even when the peer has an open request", async () => {
    const harness = deps(updateExchange);
    harness.tx.message.findMany.mockImplementation(async ({ where }) =>
      where.runId === run.id ? [] : [originalRequest],
    );

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "My notes include the report.",
      intent: "fyi",
    });

    expect(harness.tx.message.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ replyToMessageId: "incoming-update" }),
    });
    expect(harness.tx.run.create).not.toHaveBeenCalled();
  });

  const recentReceipts = Array.from({ length: 101 }, (_, i) => ({
    id: `receipt-${i}`,
    seq: 203 - i,
    blocks: [statusReceipt],
  }));

  it("keeps a returning FYI quiet when its exact reference is an update", async () => {
    const harness = deps({ ...updateExchange, replyParentRunId: "peer-run" });
    harness.tx.run.findFirst.mockResolvedValueOnce({ id: run.id }).mockResolvedValueOnce({
      sourceMessage: { replyToMessageId: "interim-status" },
    });
    harness.tx.message.findMany.mockImplementation(async ({ where }) =>
      where.runId === run.id
        ? []
        : [
            {
              id: "interim-status",
              blocks: [{ ...originalRequest.blocks[0], intent: "status" }],
            },
            ...recentReceipts,
          ],
    );

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "I noted the update.",
      intent: "fyi",
    });

    expect(harness.tx.run.create).not.toHaveBeenCalled();
    expect(harness.unreadMarks()).toHaveLength(0);
  });

  it.each([
    { intent: "fyi", status: "completed", wakeups: 0 },
    { intent: "fyi", status: "failed", wakeups: 1 },
    { intent: "status", status: "completed", wakeups: 0 },
  ] as const)(
    "handles a repeated $intent after $status with $wakeups wakeups",
    async ({ intent, status, wakeups }) => {
      const harness = deps({ ...updateExchange, replyParentRunId: "peer-run" });
      harness.tx.run.findFirst
        .mockResolvedValueOnce({ id: run.id })
        .mockResolvedValueOnce({ sourceMessage: { replyToMessageId: originalRequest.id } })
        .mockImplementationOnce(async ({ where }) => {
          expect(where.status.in).toContain("queued");
          expect(where.status.in).not.toContain("cancelled");
          return where.status.in.includes(status) ? { id: "previous-relay" } : null;
        });
      const previous = { ...previousFyi, blocks: [{ ...statusReceipt, intent }] };
      harness.tx.message.findMany.mockImplementation(async ({ where }) =>
        where.runId === run.id ? [] : [previous, originalRequest],
      );

      await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
        bot_id: "bot-target",
        message: statusReceipt.text,
        intent,
      });

      expect(harness.tx.message.create).toHaveBeenCalledTimes(2);
      expect(harness.tx.run.create).toHaveBeenCalledTimes(wakeups);
    },
  );

  it("keeps a repeated FYI quiet when an older relay completed before a file relay failed", async () => {
    const harness = deps({ ...updateExchange, replyParentRunId: "peer-run" });
    const fileFyi = { ...previousFyi, id: "file-fyi", blocks: [...previousFyi.blocks, reportFile] };
    const priorRelays = [
      { id: "failed-relay", sourceMessageId: fileFyi.id, status: "failed" },
      { id: "completed-relay", sourceMessageId: previousFyi.id, status: "completed" },
    ];
    harness.tx.run.findFirst
      .mockResolvedValueOnce({ id: run.id })
      .mockResolvedValueOnce({ sourceMessage: { replyToMessageId: originalRequest.id } })
      .mockImplementationOnce(async ({ where }) => {
        const source = where.sourceMessageId;
        const ids = typeof source === "string" ? [source] : source.in;
        return priorRelays.find(
          (relay) => ids.includes(relay.sourceMessageId) && where.status.in.includes(relay.status),
        );
      });
    harness.tx.message.findMany.mockImplementation(async ({ where }) =>
      where.runId === run.id ? [] : [fileFyi, previousFyi, originalRequest],
    );

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: statusReceipt.text,
      intent: "fyi",
    });

    expect(harness.tx.run.create).not.toHaveBeenCalled();
  });

  it("relays a new answer after a progress FYI was relayed for the same request", async () => {
    const harness = deps({ ...updateExchange, replyParentRunId: "peer-run" });
    harness.tx.run.findFirst
      .mockResolvedValueOnce({ id: run.id })
      .mockResolvedValueOnce({ sourceMessage: { replyToMessageId: originalRequest.id } })
      .mockResolvedValueOnce({ id: "completed-progress-relay" });
    harness.tx.message.findMany.mockImplementation(async ({ where }) =>
      where.runId === run.id ? [] : [previousFyi, originalRequest],
    );

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "The appointment is on Friday.",
      intent: "fyi",
    });

    expect(harness.tx.task.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        prompt: expect.stringContaining("Relay it to the user now"),
      }),
    });
  });

  it.each([
    { intent: "fyi", history: "open", wakeups: 1, unread: 0 },
    { intent: "result", history: "open", wakeups: 1, unread: 0 },
    { intent: "status", history: "linked result", wakeups: 0, unread: 0 },
    { intent: "fyi", history: "unassigned result", wakeups: 0, unread: 1 },
    { intent: "fyi", history: "older unlinked result", wakeups: 0, unread: 1 },
    { intent: "fyi", history: "oversized gap", wakeups: 0, unread: 1 },
    { intent: "fyi", history: "truncated replies", wakeups: 0, unread: 1 },
  ] as const)(
    "handles a returning $intent for an older request with history $history",
    async ({ intent, history, wakeups, unread }) => {
      const harness = deps({ ...updateExchange, replyParentRunId: "peer-run" });
      harness.tx.run.findFirst.mockResolvedValueOnce({ id: run.id }).mockResolvedValueOnce({
        sourceMessage: { replyToMessageId: originalRequest.id },
      });
      const priorResult = {
        id: "previous-result",
        seq: 2,
        blocks: [{ ...statusReceipt, intent: "result" }],
        replyToMessageId: originalRequest.id,
      };
      const recent =
        history === "unassigned result"
          ? [{ ...priorResult, seq: 204, replyToMessageId: null }, ...recentReceipts.slice(1)]
          : recentReceipts;
      const unlinkedResults =
        history === "older unlinked result" ? [{ ...priorResult, replyToMessageId: null }] : [];
      const ordinaryMessages = Array.from({ length: 101 }, (_, i) => ({
        id: `ordinary-${i}`,
        seq: 102 - i,
        replyToMessageId: null,
        blocks: [{ kind: "text", text: "Ordinary chat message." }],
      }));
      harness.tx.message.findMany.mockImplementation(async ({ where, take }) => {
        if (where.runId === run.id) return [];
        if (where.seq?.lte === undefined) return recent;
        if (history === "oversized gap" && where.blocks === undefined)
          return ordinaryMessages.slice(0, take);
        return unlinkedResults;
      });
      const hiddenResult = [
        ...recentReceipts.map((receipt) => ({ ...receipt, replyToMessageId: originalRequest.id })),
        priorResult,
      ];
      const findMessage = harness.tx.message.findUnique.getMockImplementation();
      harness.tx.message.findUnique.mockImplementation(async (args) =>
        args.where?.id === originalRequest.id
          ? {
              ...originalRequest,
              seq: 1,
              replies:
                history === "linked result"
                  ? [priorResult]
                  : history === "truncated replies"
                    ? hiddenResult.slice(0, args.select.replies.take)
                    : [],
            }
          : findMessage?.(args),
      );

      await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
        bot_id: "bot-target",
        message: "The appointment is on Friday.",
        intent,
      });

      expect(harness.tx.run.create).toHaveBeenCalledTimes(wakeups);
      expect(harness.unreadMarks()).toHaveLength(unread);
    },
  );

  it("marks a returning FYI unread when it wakes a peer and request history is incomplete", async () => {
    const harness = deps({ ...updateExchange, replyParentRunId: "peer-run" });
    harness.tx.run.findFirst.mockResolvedValueOnce({ id: run.id }).mockResolvedValueOnce({
      sourceMessage: { replyToMessageId: originalRequest.id },
    });
    harness.tx.message.findMany.mockResolvedValue(recentReceipts);
    harness.tx.steeringMessage.findFirst.mockResolvedValue({ id: "claimed-steer" });

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "My notes include the report.",
      intent: "fyi",
    });

    expect(harness.tx.run.create).toHaveBeenCalledOnce();
    expect(harness.unreadMarks()).toHaveLength(1);
    expect(harness.tx.steeringMessage.findFirst).toHaveBeenCalledWith({
      where: { runId: run.id, claimedAt: { not: null } },
      select: { id: true },
    });
  });

  it("bounds the delivery activity lookup and wakes the peer if history is incomplete", async () => {
    const harness = deps(updateExchange);
    const activity = {
      id: "tool-work",
      role: "bot",
      blocks: [{ kind: "progress", text: "Reading notes", activity: true }],
    };
    harness.tx.message.findMany.mockImplementation(async ({ where, take }) =>
      where.runId === run.id ? Array.from({ length: take ?? 101 }, () => activity) : [],
    );

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "My notes include the report.",
      intent: "result",
    });

    expect(harness.tx.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ runId: run.id }), take: 101 }),
    );
    expect(harness.tx.run.create).toHaveBeenCalledOnce();
  });

  it("keeps an unlinked result visible when older requests cannot be ruled out", async () => {
    const harness = deps();
    vi.mocked(harness.deps.prisma.message.findMany).mockResolvedValue(recentReceipts as never);
    await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "The report is ready.",
      intent: "result",
    });
    expect(harness.tx.task.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          prompt: expect.stringContaining("Relay it to the user now"),
        }),
      }),
    );
  });

  it("marks the saved update unread when older requests cannot be ruled out", async () => {
    const harness = deps(updateExchange);
    harness.tx.message.findMany.mockImplementation(async ({ where }) =>
      where.runId === run.id ? [] : recentReceipts,
    );

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "My notes include the report.",
      intent: "result",
    });

    expect(harness.tx.run.create).not.toHaveBeenCalled();
    expect(harness.unreadMarks()).toHaveLength(1);
    const blocks = expect.arrayContaining([
      expect.objectContaining({ kind: "bot_message_received", markUnread: true }),
    ]);
    expect(harness.tx.message.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ blocks }),
    });
    expect(harness.tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        threadId: "thread-target",
        payload: expect.objectContaining({ role: "user", seq: 1, blocks }),
      }),
    });
  });

  it("keeps a newer request open when a result explicitly answered an older one", async () => {
    const harness = deps();
    const request = (id: string) => ({
      id,
      blocks: [
        {
          kind: "bot_message_sent",
          toBotId: "bot-sender",
          toBotName: "Researcher",
          text: id,
          intent: "request",
        },
      ],
    });
    vi.mocked(harness.deps.prisma.message.findMany).mockResolvedValue([
      {
        id: "old-result",
        replyToMessageId: "old-request",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: "bot-sender",
            fromBotName: "Researcher",
            text: "old answer",
            intent: "result",
          },
        ],
      },
      request("new-request"),
      request("old-request"),
    ] as never);

    await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "new answer",
      intent: "result",
    });

    expect(harness.tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ replyToMessageId: "new-request" }),
      }),
    );
  });

  it("answers a follow-up request to the target's result quietly, as a fresh one", async () => {
    const prompt = (harness: ReturnType<typeof deps>) =>
      (harness.tx.task.create.mock.calls.at(-1)![0] as { data: { prompt: string } }).data.prompt;
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Analyst",
          text: "Round one done.",
          hop: 1,
          intent: "result",
          returnToMessageId: "message-result",
        },
      ],
    });
    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "Now do round two.",
      intent: "request",
    });
    expect(prompt(harness)).toContain("The user may not see your written reply.");
  });

  it("does not inherit a request reply link when messaging another bot", async () => {
    const harness = deps({
      bots: [
        { id: "bot-target", name: "Analyst", title: "", thread: { id: "thread-target" } },
        { id: "bot-other", name: "Writer", title: "", thread: { id: "thread-other" } },
      ],
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Analyst",
          text: "check Gmail",
          hop: 1,
          intent: "request",
          returnToMessageId: "message-request",
        },
      ],
    });

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-other",
      message: "unrelated update",
      intent: "fyi",
    });

    expect(harness.tx.message.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ replyToMessageId: undefined }),
      }),
    );
  });

  it("does not inherit a request reply link for an FYI to the requester", async () => {
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Analyst",
          text: "check Gmail",
          hop: 1,
          intent: "request",
          returnToMessageId: "message-request",
        },
      ],
    });

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "unrelated update",
      intent: "fyi",
    });

    expect(harness.tx.message.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ replyToMessageId: undefined }),
      }),
    );
  });

  it("links a returning FYI to the update that woke the sender", async () => {
    const harness = deps({
      hopBlocks: [{ ...updateExchange.hopBlocks[0], intent: "fyi" }],
    });

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "The notes are filed too.",
      intent: "fyi",
    });

    expect(harness.tx.message.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ replyToMessageId: "incoming-update" }),
      }),
    );
    expect(harness.tx.run.create).toHaveBeenCalledOnce();
  });

  it("delivers a returning FYI after the recipient cleared its chat", async () => {
    const harness = deps({
      hopBlocks: [{ ...updateExchange.hopBlocks[0], intent: "fyi" }],
      replyParentMissing: true,
    });

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "The notes are filed too.",
      intent: "fyi",
    });

    expect(harness.tx.message.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ replyToMessageId: undefined }),
      }),
    );
    expect(harness.tx.run.create).toHaveBeenCalledOnce();
  });

  it("keeps the reply link when a returning FYI includes a file", async () => {
    const harness = deps(updateExchange);

    await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
      bot_id: "bot-target",
      message: "Here is the report.",
      intent: "fyi",
      files: [reportFile],
    });

    expect(harness.tx.message.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          replyToMessageId: "incoming-update",
          blocks: expect.arrayContaining([reportFile]),
        }),
      }),
    );
    expect(harness.tx.run.create).toHaveBeenCalledOnce();
  });

  it("relays a later answer after a file handoff in a requested exchange", async () => {
    const requester = { id: "bot-target", name: "Coordinator" };
    const requesterRun = {
      ...run,
      id: "requester-relay",
      threadId: "thread-target",
      botId: requester.id,
      sourceMessageId: "requester-status",
    };
    const status = {
      kind: "bot_message_sent",
      toBotId: requester.id,
      toBotName: requester.name,
      text: "I am looking up the date.",
      intent: "status",
    };
    const handoff = deps({
      bots: [{ ...sender, thread: { id: run.threadId } }],
      hopBlocks: [{ ...statusReceipt, returnToMessageId: "peer-status" }],
      replyToBlocks: originalRequest.blocks,
    });
    handoff.tx.message.create.mockResolvedValueOnce({ id: "file-handoff", seq: 4 });
    await messageBot(handoff.deps, requesterRun, requester, {
      bot_id: sender.id,
      message: "Here is the schedule.",
      intent: "fyi",
      files: [reportFile],
    });
    const incoming = handoff.tx.message.create.mock.lastCall?.[0].data;
    const answer = deps({
      hopBlocks: incoming.blocks,
      replyToBlocks: incoming.replyToMessageId === "peer-status" ? [status] : undefined,
      replyParentRunId: requesterRun.id,
    });
    answer.tx.run.findFirst.mockResolvedValueOnce({ id: run.id }).mockResolvedValueOnce({
      sourceMessage: { replyToMessageId: originalRequest.id },
    });
    answer.tx.message.findMany.mockResolvedValue([originalRequest]);

    await messageBot(answer.deps, { ...run, sourceMessageId: "received-handoff" }, sender, {
      bot_id: requester.id,
      message: "The appointment is on Friday.",
      intent: "fyi",
    });

    expect(answer.tx.message.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ replyToMessageId: originalRequest.id }),
    });
    expect(answer.tx.task.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        prompt: expect.stringContaining("Relay it to the user now"),
      }),
    });
  });

  it("relays a delegated answer after an unlinked FYI and a file handoff", async () => {
    const requester = { id: "bot-target", name: "Coordinator" };
    const request = {
      kind: "bot_message_received",
      fromBotId: requester.id,
      fromBotName: requester.name,
      intent: "request",
      text: "Find the appointment date.",
      returnToMessageId: originalRequest.id,
    };
    const initialRun = { ...run, id: "delegated-run", sourceMessageId: "received-request" };
    const interim = deps({ hopBlocks: [request] });
    interim.tx.message.create.mockResolvedValueOnce({ id: "sent-fyi", seq: 3 });
    await messageBot(interim.deps, initialRun, sender, {
      bot_id: requester.id,
      message: "I can use the schedule.",
      intent: "fyi",
    });
    const receivedFyi = interim.tx.message.create.mock.lastCall?.[0].data;
    expect(receivedFyi.replyToMessageId).toBeUndefined();
    const handoff = deps({
      bots: [{ ...sender, thread: { id: run.threadId } }],
      hopBlocks: receivedFyi.blocks,
    });
    const requesterRun = {
      ...run,
      id: "requester-handoff",
      threadId: "thread-target",
      botId: requester.id,
      sourceMessageId: "received-fyi",
    };
    handoff.tx.message.create.mockResolvedValueOnce({ id: "sent-file", seq: 4 });
    await messageBot(handoff.deps, requesterRun, requester, {
      bot_id: sender.id,
      message: "Here is the schedule.",
      intent: "fyi",
      files: [reportFile],
    });

    const receivedFile = handoff.tx.message.create.mock.lastCall?.[0].data;
    const answer = deps();
    answer.tx.run.findFirst
      .mockResolvedValueOnce({ id: run.id })
      .mockResolvedValueOnce({ sourceMessage: { id: "received-fyi", ...receivedFyi } })
      .mockResolvedValueOnce({
        sourceMessage: { id: initialRun.sourceMessageId, blocks: [request] },
      });
    answer.tx.message.findUnique
      .mockResolvedValueOnce({
        blocks: receivedFile.blocks,
        replyTo:
          receivedFile.replyToMessageId === "sent-fyi"
            ? { id: "sent-fyi", blocks: interim.tx.message.create.mock.calls[0]?.[0].data.blocks }
            : null,
      })
      .mockResolvedValueOnce({ id: "sent-file", runId: requesterRun.id })
      .mockResolvedValueOnce({ runId: initialRun.id });
    answer.tx.message.findMany.mockResolvedValue([originalRequest]);

    await messageBot(answer.deps, { ...run, sourceMessageId: "received-file" }, sender, {
      bot_id: requester.id,
      message: "The appointment is on Friday.",
      intent: "fyi",
    });

    expect(answer.tx.task.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        prompt: expect.stringContaining("Relay it to the user now"),
      }),
    });
  });

  it("does not exempt a terminal reply to another terminal reply", async () => {
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Analyst",
          text: "finished",
          hop: BOT_MESSAGE_MAX_HOPS,
          intent: "result",
        },
      ],
    });
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-target", message: "acknowledged", intent: "result" },
      { returnFrom: "ended" },
    );
    expect(sent.ok).toBe(false);
    expect(harness.tx.run.create).not.toHaveBeenCalled();
  });

  it("does not let a result label bypass the hop limit toward an unrelated bot", async () => {
    const harness = deps({
      bots: [
        { id: "bot-target", name: "Analyst", title: "", thread: { id: "thread-target" } },
        { id: "bot-other", name: "Writer", title: "", thread: { id: "thread-other" } },
      ],
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Coordinator",
          text: "please finish",
          hop: BOT_MESSAGE_MAX_HOPS,
          intent: "request",
        },
      ],
    });
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-other", message: "keep going", intent: "result" },
    );
    expect(sent.ok).toBe(false);
    expect(harness.tx.run.create).not.toHaveBeenCalled();
  });

  it("keeps model-supplied status updates subject to the hop limit", async () => {
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Coordinator",
          text: "please finish",
          hop: BOT_MESSAGE_MAX_HOPS,
          intent: "request",
        },
      ],
    });
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-target", message: "still working", intent: "status" },
    );
    expect(sent.ok).toBe(false);
  });

  it("keeps a chain going past six bot-to-bot messages", async () => {
    const harness = deps({
      hopBlocks: [
        { kind: "bot_message_received", fromBotId: "b", fromBotName: "B", text: "hi", hop: 6 },
      ],
    });
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-target", message: "again" },
    );
    expect(sent.ok).toBe(true);
    expect(harness.tx.run.create).toHaveBeenCalledOnce();
    expect(harness.tx.message.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          threadId: "thread-target",
          blocks: expect.arrayContaining([
            expect.objectContaining({ kind: "bot_message_received", hop: 7 }),
          ]),
        }),
      }),
    );
  });

  it("keeps a person-started chain going", async () => {
    const harness = deps({
      hopBlocks: [
        { kind: "bot_message_received", fromBotId: "b", fromBotName: "B", text: "hi", hop: 1 },
      ],
    });
    const sent = await messageBot(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      { bot_id: "bot-target", message: "carry on" },
    );
    expect(sent.ok).toBe(true);
  });
});

describe("hop lookup", () => {
  it("treats a run a person started as the start of a chain", async () => {
    const prisma = { message: { findUnique: vi.fn() } } as unknown as PrismaClient;
    expect(await currentBotMessageHop(prisma, null)).toBe(0);
    expect(prisma.message.findUnique).not.toHaveBeenCalled();
  });

  it("reads the hop back off the message that woke the bot", async () => {
    const prisma = {
      message: {
        findUnique: vi.fn().mockResolvedValue({
          blocks: [
            { kind: "text", text: "noise" },
            { kind: "bot_message_received", fromBotId: "b", fromBotName: "B", text: "x", hop: 3 },
          ],
        }),
      },
    } as unknown as PrismaClient;
    expect(await currentBotMessageHop(prisma, "message-1")).toBe(3);
  });

  it("requires the linked request to target the agent that sent the wake-up", async () => {
    const prisma = {
      message: {
        findUnique: vi.fn().mockResolvedValue({
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: "requester",
              fromBotName: "Requester",
              text: "work on this",
              intent: "result",
              returnToMessageId: "request-message",
            },
          ],
          replyTo: {
            id: "different-message",
            blocks: [
              {
                kind: "bot_message_sent",
                toBotId: "other-agent",
                toBotName: "Other agent",
                text: "work on this",
                intent: "request",
              },
            ],
          },
        }),
        findMany: vi.fn().mockResolvedValue([]),
      },
    } as unknown as PrismaClient;

    await expect(loadBotMessageContext(prisma, "message-source")).resolves.toMatchObject({
      repliesToRequest: false,
      repliesToOwnRequest: false,
    });
  });

  it("counts a later result as the answer to the bot's open request", async () => {
    const received = (intent: string) => ({
      kind: "bot_message_received",
      fromBotId: "requester",
      fromBotName: "Requester",
      text: "done",
      intent,
    });
    const sentRequest = {
      id: "message-request",
      blocks: [
        {
          kind: "bot_message_sent",
          toBotId: "requester",
          toBotName: "Requester",
          text: "do it",
          intent: "request",
        },
      ],
    };
    const context = (earlier: unknown[], linkedToUpdate = false) =>
      loadBotMessageContext(
        {
          message: {
            findUnique: vi.fn().mockResolvedValue({
              blocks: [received("result")],
              threadId: "thread-1",
              seq: 5,
              replyTo: linkedToUpdate
                ? {
                    id: "interim-update",
                    blocks: [{ ...sentRequest.blocks[0], intent: "status" }],
                  }
                : null,
            }),
            findMany: vi.fn().mockResolvedValue(earlier),
          },
        } as unknown as PrismaClient,
        "message-source",
      );
    await expect(
      context([{ id: "message-status", blocks: [received("status")] }, sentRequest]),
    ).resolves.toMatchObject({ repliesToRequest: true, repliesToOwnRequest: false });
    await expect(
      context([{ id: "message-result", blocks: [received("result")] }, sentRequest]),
    ).resolves.toMatchObject({ repliesToRequest: false });
    await expect(context([])).resolves.toMatchObject({ repliesToRequest: false });
    await expect(context([sentRequest], true)).resolves.toMatchObject({
      repliesToRequest: true,
      repliesToOwnRequest: false,
    });
  });

  it("does not count a link to the bot's own result as a reply to its request", async () => {
    const prisma = {
      message: {
        findUnique: vi.fn().mockResolvedValue({
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: "requester",
              fromBotName: "Requester",
              text: "again",
              intent: "request",
            },
          ],
          replyTo: {
            id: "message-result",
            blocks: [
              {
                kind: "bot_message_sent",
                toBotId: "requester",
                toBotName: "Requester",
                text: "42",
                intent: "result",
              },
            ],
          },
        }),
        findMany: vi.fn().mockResolvedValue([]),
      },
    } as unknown as PrismaClient;
    await expect(loadBotMessageContext(prisma, "message-source")).resolves.toMatchObject({
      repliesToRequest: false,
      repliesToOwnRequest: false,
    });
  });

  it.each([
    ["result", true],
    ["status", true],
    ["fyi", true],
    ["request", false],
    ["question", false],
    [undefined, false],
  ])("classifies a linked %s message as a returned answer: %s", async (intent, expected) => {
    const prisma = {
      message: {
        findUnique: vi.fn().mockResolvedValue({
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: "requester",
              fromBotName: "Requester",
              text: "work on this",
              intent,
              returnToMessageId: "return-echo",
            },
          ],
          replyTo: {
            id: "request-message",
            blocks: [
              {
                kind: "bot_message_sent",
                toBotId: "requester",
                toBotName: "Requester",
                text: "work on this",
                intent: "request",
              },
            ],
          },
        }),
      },
    } as unknown as PrismaClient;

    await expect(loadBotMessageContext(prisma, "message-source")).resolves.toMatchObject({
      repliesToRequest: expected,
      // Any intent that links to the bot's own request replies to it.
      repliesToOwnRequest: true,
    });
  });
});

describe("hardening", () => {
  it("does not deliver twice when the tool call is re-executed", async () => {
    const harness = deps({ alreadyDelivered: { id: "message-1" } });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
      deliveryKey: "call-1",
    });

    expect(sent).toMatchObject({ ok: true, replayed: true, botId: "bot-target" });
    expect(harness.tx.run.create).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("stamps the delivery so a retry can recognise it", async () => {
    const harness = deps();
    await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
      deliveryKey: "call-1",
    });
    expect(harness.tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clientNonce: "bot-message:call-1" }),
      }),
    );
  });

  it("still delivers when the caller supplies no delivery key", async () => {
    const harness = deps();
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
    });
    expect(sent.ok).toBe(true);
    expect(harness.tx.run.create).toHaveBeenCalled();
  });

  it("does not deliver to a bot archived while the message was being sent", async () => {
    const harness = deps({ targetArchived: true });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
    });
    expect(sent).toMatchObject({ ok: false });
    expect(harness.tx.run.create).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("treats a delivery-key unique conflict as a replay", async () => {
    const harness = deps({ uniqueConflictOnCommit: true });
    // After both retries miss and the loser hits P2002, the winner is visible.
    (harness.deps.prisma.message.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "message-winner",
    });

    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
      deliveryKey: "call-1",
    });

    expect(sent).toMatchObject({ ok: true, replayed: true, botId: "bot-target" });
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("retries a serialization conflict without dropping the delivery", async () => {
    const harness = deps({ transactionConflictOnce: true });
    const sent = await messageBot(harness.deps, run, sender, {
      bot_id: "bot-target",
      message: "chart it",
    });
    expect(sent.ok).toBe(true);
    expect(harness.deps.prisma.$transaction).toHaveBeenCalledTimes(2);
    // The retried delivery keeps the thread-lock budget.
    expect(harness.deps.prisma.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
      timeout: 20_000,
    });
    expect(harness.enqueue).toHaveBeenCalledOnce();
  });
});

describe("quiet delegated replies", () => {
  const request = (intent: string) => ({
    hopBlocks: [
      {
        kind: "bot_message_received",
        fromBotId: "bot-target",
        fromBotName: "Coordinator",
        text: "research this",
        hop: 1,
        intent,
        returnToMessageId: "message-request",
      },
    ],
  });
  const delegated = { ...run, sourceMessageId: "message-source" };
  const answer = (harness: ReturnType<typeof deps>, text = "The answer is 42.") =>
    returnDelegatedReplyQuietly(harness.deps as never, delegated, sender, text);

  it("delivers a request's answer while the run is going, under the automatic return's key", async () => {
    const harness = deps(request("request"));
    vi.mocked(harness.deps.prisma.message.findMany).mockResolvedValue([
      {
        id: "message-status",
        blocks: [
          {
            kind: "bot_message_sent",
            toBotId: "bot-target",
            toBotName: "Coordinator",
            text: "still looking",
            intent: "status",
          },
        ],
      },
    ] as never);
    await expect(answer(harness)).resolves.toBe("sent");
    expect(harness.tx.run.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: "running" }) }),
    );
    expect(harness.tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clientNonce: "bot-message:auto-outcome:run-1" }),
      }),
    );
    expect(harness.tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clientNonce: "bot-quiet-reply:run-1" }),
      }),
    );
    expect(harness.enqueue).toHaveBeenCalledOnce();
  });

  it("keeps the answer in the chat once the run asked the user something", async () => {
    const harness = deps(request("request"));
    vi.mocked(harness.deps.prisma.message.findMany).mockResolvedValue([
      { id: "message-ask", blocks: [{ kind: "ask", text: "Which repo?" }] },
    ] as never);
    await expect(answer(harness)).resolves.toBe("skipped");
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("keeps the answer in the chat after the run already sent the requester a result", async () => {
    const harness = deps(request("request"));
    vi.mocked(harness.deps.prisma.message.findMany).mockResolvedValue([
      {
        id: "message-result",
        blocks: [
          {
            kind: "bot_message_sent",
            toBotId: "bot-target",
            toBotName: "Coordinator",
            text: "Here it is.",
            intent: "result",
          },
        ],
      },
    ] as never);
    await expect(answer(harness)).resolves.toBe("skipped");
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ["The answer is 42.", "sent"],
    ["The revised answer is 43.", "skipped"],
  ] as const)(
    "keeps retrying a previously returned answer idempotent (%s)",
    async (text, outcome) => {
      const harness = deps({ ...request("request"), alreadyDelivered: { id: "delivered" } });
      vi.mocked(harness.deps.prisma.message.findMany).mockResolvedValue([
        {
          id: "message-result",
          clientNonce: "bot-quiet-reply:run-1",
          blocks: [
            {
              kind: "bot_message_sent",
              toBotId: "bot-target",
              toBotName: "Coordinator",
              text: "The answer is 42.",
              intent: "result",
            },
          ],
        },
      ] as never);

      await expect(answer(harness, text)).resolves.toBe(outcome);
      expect(harness.tx.message.create).not.toHaveBeenCalled();
      expect(harness.enqueue).not.toHaveBeenCalled();
    },
  );

  it("keeps the answer in the chat when the user wrote to the bot while it worked", async () => {
    const harness = deps(request("request"));
    vi.mocked(harness.deps.prisma.message.findMany).mockResolvedValue([
      { id: "held-message", role: "user", blocks: [{ kind: "text", text: "Another question" }] },
    ] as never);
    await expect(answer(harness)).resolves.toBe("skipped");
  });

  it("leaves a connected agent's answer alone because there is no local return link", async () => {
    const harness = deps({
      hopBlocks: [{ ...request("request").hopBlocks[0], returnToMessageId: undefined }],
    });
    await expect(answer(harness)).resolves.toBe("skipped");
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("keeps the answer in the chat when no active requester takes it", async () => {
    const harness = deps({ ...request("request"), requesterArchived: true });
    await expect(answer(harness)).resolves.toBe("undelivered");
  });

  it("keeps an answer too long to deliver whole in the chat", async () => {
    const harness = deps(request("request"));
    await expect(answer(harness, "x".repeat(BOT_MESSAGE_MAX_LENGTH + 1))).resolves.toBe(
      "undelivered",
    );
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it("keeps the answer in the chat when the delivery fails", async () => {
    const harness = deps({ ...request("request"), senderRunning: false });
    await expect(answer(harness)).resolves.toBe("undelivered");
  });

  it("answers a fresh question quietly too", async () => {
    const harness = deps(request("question"));
    await expect(answer(harness)).resolves.toBe("sent");
    expect(harness.enqueue).toHaveBeenCalledOnce();
  });

  it("keeps the answer to a request or question that replies to the bot's own request", async () => {
    for (const intent of ["request", "question"]) {
      const harness = deps({
        ...request(intent),
        replyToBlocks: [
          {
            kind: "bot_message_sent",
            toBotId: "bot-target",
            toBotName: "Coordinator",
            text: "draft the post",
            intent: "request",
          },
        ],
      });
      await expect(answer(harness)).resolves.toBe("skipped");
      expect(harness.enqueue).not.toHaveBeenCalled();
    }
  });

  it("answers a follow-up request to the bot's own result quietly, round after round", async () => {
    for (const intent of ["request", "question"]) {
      const harness = deps({
        ...request(intent),
        replyToBlocks: [
          {
            kind: "bot_message_sent",
            toBotId: "bot-target",
            toBotName: "Coordinator",
            text: "Round one: the answer is 42.",
            intent: "result",
          },
        ],
      });
      await expect(answer(harness, "Round two: still 42.")).resolves.toBe("sent");
      expect(harness.enqueue).toHaveBeenCalledOnce();
    }
  });

  it("keeps answers to updates in the chat", async () => {
    for (const intent of ["fyi", "status", "result"]) {
      const harness = deps(request(intent));
      await expect(answer(harness)).resolves.toBe("skipped");
      expect(harness.enqueue).not.toHaveBeenCalled();
    }
  });
});

describe("quiet teammate updates", () => {
  const update = (intent: string, replyToIntent?: string) => ({
    hopBlocks: [
      {
        kind: "bot_message_received",
        fromBotId: "bot-target",
        fromBotName: "Coordinator",
        text: "deploy done",
        hop: 1,
        intent,
        returnToMessageId: "message-request",
      },
    ],
    ...(replyToIntent
      ? {
          replyToBlocks: [
            {
              kind: "bot_message_sent",
              toBotId: "bot-target",
              toBotName: "Coordinator",
              text: "deploy it",
              intent: replyToIntent,
            },
          ],
        }
      : {}),
  });
  const delegated = { ...run, sourceMessageId: "message-source" };

  it("ends a status, FYI or result nobody asked for quietly", async () => {
    for (const intent of ["fyi", "status", "result"]) {
      const harness = deps(update(intent));
      await expect(peerUpdateEndsQuietly(harness.deps.prisma, delegated)).resolves.toBe(true);
    }
  });

  it("ends a follow-up to the bot's own answer quietly", async () => {
    const harness = deps(update("status", "result"));
    await expect(peerUpdateEndsQuietly(harness.deps.prisma, delegated)).resolves.toBe(true);
  });

  it("shows a result or status for the bot's own request or question", async () => {
    for (const asked of ["request", "question"]) {
      for (const intent of ["result", "status"]) {
        const harness = deps(update(intent, asked));
        await expect(peerUpdateEndsQuietly(harness.deps.prisma, delegated)).resolves.toBe(false);
      }
    }
  });

  it("shows the turn once it asked the user something or the user wrote to the bot", async () => {
    const asked = deps(update("fyi"));
    vi.mocked(asked.deps.prisma.message.findMany).mockResolvedValue([
      { id: "message-ask", blocks: [{ kind: "ask", text: "Roll back?" }] },
    ] as never);
    await expect(peerUpdateEndsQuietly(asked.deps.prisma, delegated)).resolves.toBe(false);
    const steered = deps(update("fyi"));
    vi.mocked(steered.deps.prisma.steeringMessage.findFirst).mockResolvedValue({
      id: "claimed-steer",
    } as never);
    await expect(peerUpdateEndsQuietly(steered.deps.prisma, delegated)).resolves.toBe(false);
  });

  it("keeps a turn a request started out of the update path", async () => {
    const harness = deps(update("request"));
    await expect(peerUpdateEndsQuietly(harness.deps.prisma, delegated)).resolves.toBe(false);
  });
});

describe("automatic outcome return", () => {
  it("still tells the requester of a failure after its result went out", async () => {
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Coordinator",
          text: "research this",
          hop: 1,
          intent: "request",
          returnToMessageId: "message-request",
        },
      ],
    });
    vi.mocked(harness.deps.prisma.message.findMany).mockResolvedValue([
      {
        id: "message-result",
        blocks: [
          {
            kind: "bot_message_sent",
            toBotId: "bot-target",
            toBotName: "Coordinator",
            text: "42",
            intent: "result",
          },
        ],
      },
    ] as never);
    const delegated = { ...run, sourceMessageId: "message-source" };
    await expect(
      returnBotMessageOutcome(harness.deps, delegated, sender, "Could not complete", "status"),
    ).resolves.toBe(true);
    expect(harness.enqueue).not.toHaveBeenCalled();
    await expect(
      returnBotMessageOutcome(harness.deps, delegated, sender, "Could not complete", "status", {
        forceUnread: true,
        failed: true,
      }),
    ).resolves.toBe(true);
    expect(harness.tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          clientNonce: "bot-message:auto-outcome-after-result:run-1",
        }),
      }),
    );
    expect(harness.enqueue).toHaveBeenCalledOnce();
  });

  it("returns the requester’s answer quietly even at the hop limit", async () => {
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Coordinator",
          text: "research this",
          hop: BOT_MESSAGE_MAX_HOPS,
          intent: "request",
          returnToMessageId: "message-request",
        },
      ],
    });
    const delegated = { ...run, sourceMessageId: "message-source" };
    await expect(
      returnDelegatedReplyQuietly(harness.deps as never, delegated, sender, "42"),
    ).resolves.toBe("sent");
    expect(harness.tx.run.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: "running" }) }),
    );
    expect(harness.enqueue).toHaveBeenCalledOnce();
  });

  it("routes a delegated run's final text back to its coordinator", async () => {
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Coordinator",
          text: "research this",
          hop: 1,
          intent: "request",
          returnToMessageId: "message-request",
        },
      ],
    });
    const returned = await returnBotMessageOutcome(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      "The answer is 42.",
    );
    expect(returned).toBe(true);
    expect(harness.tx.run.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ trigger: "bot_message" }) }),
    );
    expect(harness.tx.run.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ["completed", "failed", "cancelled"] },
        }),
      }),
    );
    expect(harness.enqueue).toHaveBeenCalledOnce();
    expect(harness.deps.prisma.run.updateMany).toHaveBeenCalledWith({
      where: {
        id: run.id,
        status: { in: ["completed", "failed", "cancelled"] },
        botOutcomeReturnedAt: null,
      },
      data: { botOutcomeReturnedAt: expect.any(Date) },
    });
  });

  describe("from a request sent in a team-chat conversation", () => {
    const fromTarget = (intent: string) => ({
      kind: "bot_message_received",
      fromBotId: "bot-target",
      fromBotName: "Coordinator",
      text: "research this",
      hop: 1,
      intent,
      returnToMessageId: "message-request",
    });
    const threadsWritten = (harness: ReturnType<typeof deps>) => ({
      message: harness.tx.message.create.mock.calls.map(
        ([args]) => (args as { data: { threadId: string } }).data.threadId,
      ),
      run: (harness.tx.run.create.mock.calls[0]![0] as { data: { threadId: string } }).data
        .threadId,
    });

    // That conversation's thread relays the requester's next turn to the chat app; its main chat
    // does not reach the people who asked.
    it("returns the answer to that conversation, where the requester relays it", async () => {
      const harness = deps({
        hopBlocks: [fromTarget("request")],
        requestThread: "thread-team-chat",
      });
      await returnBotMessageOutcome(
        harness.deps,
        { ...run, sourceMessageId: "message-source" },
        sender,
        "The answer is 42.",
      );
      expect(threadsWritten(harness)).toEqual({
        message: ["thread-sender", "thread-team-chat"],
        run: "thread-team-chat",
      });
      expect(harness.notify).toHaveBeenCalledWith("thread-team-chat", 7);
    });

    it("asks the requester a question about its request in that conversation", async () => {
      const harness = deps({
        hopBlocks: [fromTarget("request")],
        requestThread: "thread-team-chat",
      });
      await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
        bot_id: "bot-target",
        message: "Which account?",
        intent: "question",
      });
      expect(threadsWritten(harness).run).toBe("thread-team-chat");
    });

    it.each([
      ["an FYI to the requester", "request", "fyi"],
      ["a reply to the requester's update", "status", "result"],
      ["a new request after the requester's FYI", "fyi", "request"],
      ["a new request back to the requester", "request", "request"],
    ])("sends %s to the requester's own chat", async (_label, received, sent) => {
      const harness = deps({
        hopBlocks: [fromTarget(received)],
        requestThread: "thread-team-chat",
      });
      await messageBot(harness.deps, { ...run, sourceMessageId: "message-source" }, sender, {
        bot_id: "bot-target",
        message: "for your records",
        intent: sent as "fyi" | "result" | "request",
      });
      expect(threadsWritten(harness).run).toBe("thread-target");
    });
  });

  it("still returns a final result after an interim status update", async () => {
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Coordinator",
          text: "research this",
          hop: 1,
          intent: "request",
          returnToMessageId: "message-request",
        },
      ],
    });
    vi.mocked(harness.deps.prisma.message.findMany).mockResolvedValue([
      {
        blocks: [
          {
            kind: "bot_message_sent",
            toBotId: "bot-target",
            toBotName: "Coordinator",
            text: "still looking",
            hop: 2,
            intent: "status",
          },
        ],
      },
    ] as never);

    const returned = await returnBotMessageOutcome(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      "The answer is 42.",
    );

    expect(returned).toBe(true);
    expect(harness.enqueue).toHaveBeenCalledOnce();
  });

  it("skips the automatic return when a result was already sent", async () => {
    const harness = deps({
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Coordinator",
          text: "research this",
          hop: 1,
          intent: "request",
          returnToMessageId: "message-request",
        },
      ],
    });
    vi.mocked(harness.deps.prisma.message.findMany).mockResolvedValue([
      {
        blocks: [
          {
            kind: "bot_message_sent",
            toBotId: "bot-target",
            toBotName: "Coordinator",
            text: "done",
            hop: 2,
            intent: "result",
          },
        ],
      },
    ] as never);

    const returned = await returnBotMessageOutcome(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      "The answer is 42.",
    );

    expect(returned).toBe(true);
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.deps.prisma.run.updateMany).toHaveBeenCalled();
  });

  it("counts the outcome as returned once the requesting bot is archived", async () => {
    const harness = deps({
      requesterArchived: true,
      hopBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-target",
          fromBotName: "Coordinator",
          text: "research this",
          hop: 1,
          intent: "request",
          returnToMessageId: "message-request",
        },
      ],
    });

    const returned = await returnBotMessageOutcome(
      harness.deps,
      { ...run, sourceMessageId: "message-source" },
      sender,
      "The answer is 42.",
    );

    expect(returned).toBe(true);
    expect(harness.deps.prisma.bot.findFirst).toHaveBeenCalledWith({
      where: { id: "bot-target", spaceId: run.spaceId, archivedAt: null },
      select: { id: true },
    });
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.deps.prisma.run.updateMany).toHaveBeenCalledWith({
      where: {
        id: run.id,
        status: { in: ["completed", "failed", "cancelled"] },
        botOutcomeReturnedAt: null,
      },
      data: { botOutcomeReturnedAt: expect.any(Date) },
    });
  });
});

describe("waiting on the user", () => {
  const delegated = {
    ...run,
    sourceMessageId: "message-source",
    trigger: "bot_message",
  };
  const request = {
    kind: "bot_message_received",
    fromBotId: "bot-target",
    fromBotName: "Coordinator",
    text: "research this",
    hop: BOT_MESSAGE_MAX_HOPS,
    intent: "request",
    returnToMessageId: "message-request",
  };

  it("tells the requesting bot right away, even at the hop limit", async () => {
    const harness = deps({ hopBlocks: [request] });

    await reportBotMessageWait(harness.deps, delegated, sender, "Which city?", "attempt-1");

    expect(harness.tx.run.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "waiting_input" }),
      }),
    );
    expect(harness.tx.message.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          threadId: "thread-target",
          clientNonce: "bot-message:waiting:attempt-1",
          blocks: expect.arrayContaining([
            expect.objectContaining({
              intent: "status",
              text: expect.stringContaining("Which city?"),
            }),
          ]),
        }),
      }),
    );
    expect(harness.enqueue).toHaveBeenCalledOnce();
  });

  it("says nothing when no bot is waiting on the run", async () => {
    const harness = deps({ hopBlocks: [{ ...request, intent: "fyi" }] });

    await reportBotMessageWait(
      harness.deps,
      { ...delegated, trigger: "user" },
      sender,
      "Which city?",
      "attempt-1",
    );
    await reportBotMessageWait(harness.deps, delegated, sender, "Which city?", "attempt-2");

    expect(harness.tx.run.create).not.toHaveBeenCalled();
  });
});

describe("the team-chat message a bot-to-bot chain started from", () => {
  type Message = { blocks?: unknown[]; runId?: string };
  type Run = {
    trigger: string;
    sourceMessageId?: string;
    delegatedFromRunId?: string;
    clientNonce?: string;
    externalConversationId?: string;
  };
  function chain(messages: Record<string, Message>, runs: Record<string, Run>) {
    return {
      message: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          const message = messages[where.id];
          return message ? { blocks: message.blocks ?? [], runId: message.runId ?? null } : null;
        }),
      },
      run: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          const found = runs[where.id];
          return found
            ? {
                trigger: found.trigger,
                sourceMessageId: found.sourceMessageId ?? null,
                delegatedFromRunId: found.delegatedFromRunId ?? null,
                threadId: found.externalConversationId ? "thread-slack" : "thread-main",
                sourceMessage: { clientNonce: found.clientNonce ?? null },
                thread: {
                  externalConversation: found.externalConversationId
                    ? { id: found.externalConversationId, userId: "owner-1" }
                    : null,
                },
              }
            : null;
        }),
      },
    } as unknown as PrismaClient;
  }
  const received = (intent: string, returnToMessageId?: string) => ({
    kind: "bot_message_received",
    fromBotId: "bot-x",
    fromBotName: "Bot",
    text: "work",
    hop: 1,
    intent,
    ...(returnToMessageId ? { returnToMessageId } : {}),
  });
  // A Slack mention woke run-slack, which asked a teammate (run-teammate), which asked a third bot.
  // run-helper continues run-slack after its helper finished.
  const runs: Record<string, Run> = {
    "run-slack": {
      trigger: "messaging",
      clientNonce: "team:event-1",
      externalConversationId: "conversation-1",
    },
    "run-helper": { trigger: "helper_result", delegatedFromRunId: "run-slack" },
    "run-teammate": { trigger: "bot_message", sourceMessageId: "teammate-asked" },
    "run-owner": { trigger: "user" },
    "run-lost": { trigger: "bot_message", sourceMessageId: "removed" },
    "run-damaged": { trigger: "bot_message", sourceMessageId: "damaged" },
  };
  const messages: Record<string, Message> = {
    "slack-sent": { runId: "run-slack" },
    "helper-sent": { runId: "run-helper" },
    "teammate-asked": { blocks: [received("request", "slack-sent")] },
    "teammate-sent": { runId: "run-teammate" },
    "third-asked": { blocks: [received("question", "teammate-sent")] },
    "answer-back": { blocks: [received("result", "teammate-sent")] },
    "update-sent": { blocks: [received("fyi", "teammate-sent")] },
    "helper-asked": { blocks: [received("request", "helper-sent")] },
    "owner-sent": { runId: "run-owner" },
    "owner-asked": { blocks: [received("request", "owner-sent")] },
    "agent-asked": { blocks: [received("request")] },
    "link-gone": { blocks: [received("request", "deleted")] },
    "lost-sent": { runId: "run-lost" },
    "after-lost": { blocks: [received("request", "lost-sent")] },
    damaged: { blocks: [{ kind: "text", text: "work" }] },
    "damaged-sent": { runId: "run-damaged" },
    "after-damaged": { blocks: [received("request", "damaged-sent")] },
  };
  const source = {
    externalConversationId: "conversation-1",
    ownerUserId: "owner-1",
    threadId: "thread-slack",
    clientNonce: "team:event-1",
  };

  // Each message is traced through the run that sent it, so an update or FYI is traced too.
  it.each([
    ["a request", "teammate-asked"],
    ["a request further down the chain", "third-asked"],
    ["the answer back", "answer-back"],
    ["an update a teammate sent while working on it", "update-sent"],
    ["a request a helper's turn sent", "helper-asked"],
  ])("is found from %s", async (_label, messageId) => {
    await expect(teamChatChainSource(chain(messages, runs), messageId)).resolves.toEqual(source);
  });

  it("is none for a chain a person started in the app, or a connected agent's message", async () => {
    const prisma = chain(messages, runs);
    await expect(teamChatChainSource(prisma, "owner-asked")).resolves.toBe("none");
    await expect(teamChatChainSource(prisma, "agent-asked")).resolves.toBe("none");
    await expect(teamChatChainSource(prisma, "removed")).resolves.toBe("none");
  });

  it("is unknown once a link in the chain is gone", async () => {
    const prisma = chain(messages, runs);
    await expect(teamChatChainSource(prisma, "link-gone")).resolves.toBe("unknown");
    await expect(teamChatChainSource(prisma, "after-lost")).resolves.toBe("unknown");
    await expect(teamChatChainSource(prisma, "after-damaged")).resolves.toBe("unknown");
  });
});
