import type { MessagingSendRequest, MessagingSurface } from "@rakazo/adapter-kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../../runs/assembly/run-context.js";
import type { ToolCall } from "../../runs/tools/run-tool-gate.js";
import { MessagingSendError } from "../chat-sdk-surface.js";
import { teamChatTools } from "./team-chat-tools.js";
import {
  BROADCAST_TEAM_CHAT_REPLY,
  DELETE_TEAM_CHAT_MESSAGE,
  GET_TEAM_CHAT_MESSAGE_LINK,
  REPLY_BUSINESS_CHAT,
} from "./team-chat-tools.tool-definition.js";

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** Prisma's filters this module uses: equals, in, not, lt, startsWith, OR and AND. */
function matches(row: Row, where: Where = {}): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as Where[]).some((part) => matches(row, part));
    if (key === "AND") return (condition as Where[]).every((part) => matches(row, part));
    const value = row[key];
    if (condition instanceof Date) return value instanceof Date && +value === +condition;
    if (condition === null || typeof condition !== "object") return value === condition;
    return Object.entries(condition).every(([op, operand]) =>
      op === "in"
        ? (operand as unknown[]).includes(value)
        : op === "not"
          ? value !== operand
          : op === "lt"
            ? (value as Date | string) < (operand as Date | string)
            : op === "startsWith" && typeof value === "string" && value.startsWith(String(operand)),
    );
  });
}

/** Newest first by createdAt, then id, as the module orders sent messages. */
function newestFirst(a: Row, b: Row): number {
  return (
    +(b.createdAt as Date) - +(a.createdAt as Date) || String(b.id).localeCompare(String(a.id))
  );
}

/** Each sent row is a millisecond newer than the one before it. */
let clock: number;

function tick(): Date {
  clock += 1;
  return new Date(clock);
}

const conversations: Row[] = [
  {
    id: "conv-1",
    provider: "slack",
    conversationId: "slack:C1",
    spaceId: "space-1",
    botId: "bot-1",
  },
  {
    id: "conv-2",
    provider: "slack",
    conversationId: "slack:C2",
    spaceId: "space-1",
    botId: "bot-1",
  },
];

let externalMessages: Row[];
let outbound: Row[];
let sends: MessagingSendRequest[];
let deleted: Array<[string, string]>;
let capabilities: Record<string, boolean>;
let runs: Row[];
let runLookups: number;
/** Reads of the chat messages the bot's posts answered. */
let originLookups: number;
/** How many calls of each kind succeed before the chat app fails. */
let failAfter: Partial<Record<"send" | "link" | "delete", number>>;

/** What the chat app throws once a kind runs out of successful calls. */
let failure: Error;
/** Runs after each call the chat app completes. */
let afterCall: () => void;

function failing(kind: "send" | "link" | "delete") {
  const left = failAfter[kind];
  if (left === undefined) return;
  if (left === 0) throw failure;
  failAfter[kind] = left - 1;
}

function received(overrides: Row): Row {
  return {
    externalConversationId: "conv-1",
    kind: "mention",
    senderIsBot: false,
    replyThreadId: "1.001",
    runId: null,
    threadMessageId: null,
    ...overrides,
  };
}

function sent(overrides: Row): Row {
  return {
    createdAt: tick(),
    kind: "team",
    status: "sent",
    threadId: "slack:C1:1.001",
    sourceMessageId: "reply-1",
    ...overrides,
  };
}

const prisma = {
  thread: {
    findUnique: async ({ where }: { where: { id: string } }) =>
      where.id === "thread-1" ? { externalConversationId: "conv-1" } : null,
  },
  externalConversation: {
    findFirst: async ({ where }: { where: Where }) => {
      const row = conversations.find((conversation) => matches(conversation, where));
      return row && { ...row, thread: { id: row.id === "conv-1" ? "thread-1" : "thread-2" } };
    },
  },
  externalMessage: {
    findFirst: async ({ where }: { where: Where }) => {
      originLookups += 1;
      return externalMessages.filter((row) => matches(row, where)).at(-1) ?? null;
    },
    findMany: async ({ where }: { where: Where }) => {
      originLookups += 1;
      return externalMessages.filter((row) => matches(row, where));
    },
  },
  message: {
    // Bot replies and the message that woke the run, in conversation 1's thread.
    findMany: async ({ where }: { where: Where }) =>
      ["reply-1", "reply-2", "msg-in-1"]
        .map((id) => ({ id, threadId: "thread-1" }))
        .filter((row) => matches(row, where)),
  },
  run: {
    findMany: async ({ where }: { where: Where }) => {
      runLookups += 1;
      return runs.filter((row) => matches(row, where));
    },
  },
  spaceMember: {
    findUnique: async ({ where }: { where: { spaceId_userId: { userId: string } } }) => {
      const role = spaceRoles[where.spaceId_userId.userId];
      return role ? { role } : null;
    },
  },
  externalEffect: {
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string; status: string };
      data: { status: string };
    }) => {
      const effect = effects.get(where.id);
      if (effect?.status !== where.status) return { count: 0 };
      effect.status = data.status;
      return { count: 1 };
    },
  },
  messagingOutbound: {
    findMany: async ({ where, take }: { where: Where; take?: number }) =>
      outbound
        .filter((row) => matches(row, where))
        .sort(newestFirst)
        .slice(0, take ?? outbound.length),
    upsert: async ({ where, create }: { where: { idempotencyKey: string }; create: Row }) => {
      const existing = outbound.find((row) => row.idempotencyKey === where.idempotencyKey);
      if (existing) return existing;
      const row = {
        id: `out-${outbound.length + 1}`,
        createdAt: tick(),
        ...create,
      };
      outbound.push(row);
      return row;
    },
    updateMany: async ({ where, data }: { where: Where; data: Row }) => {
      const rows = outbound.filter((row) => matches(row, where));
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    },
  },
};

const surface = {
  platforms: () => [
    {
      provider: "slack",
      capabilities: { direct: true, groups: true, receipt: null, ...capabilities },
      // Parts of at most 10 characters, so a longer reply splits.
      outbound: { split: (body: string) => body.match(/.{1,10}/g) ?? [] },
    },
  ],
  sendToThread: async (request: MessagingSendRequest) => {
    failing("send");
    sends.push(request);
    afterCall();
    return { handle: `2.00${sends.length}` };
  },
  getMessageLink: async (threadId: string, handle: string) => {
    failing("link");
    return `https://chat.example/${threadId}/${handle}`;
  },
  deleteMessage: async (threadId: string, handle: string) => {
    failing("delete");
    deleted.push([threadId, handle]);
    afterCall();
    return true;
  },
} as unknown as MessagingSurface;

function call(
  name: string,
  args: Record<string, unknown> = {},
  options: {
    owner?: boolean;
    effectKey?: string;
    prior?: unknown;
    claimedEffect?: boolean;
    state?: Record<string, unknown>;
    /** Who started the run; the bot's creator by default. */
    requester?: string;
  } = {},
) {
  // Each call is a new one unless it names the call it repeats.
  calls += 1;
  const effectKey = options.effectKey ?? `effect-call-${calls}`;
  // As the gate does: a settled effect returns its result, else the call claims it.
  claimOrReturn.mockImplementation(async () => {
    if (options.prior !== undefined) return options.prior;
    const effect = effects.get(effectKey);
    if (effect?.status === "completed") return effect.result;
    effects.set(effectKey, { status: "executing" });
    toolCall.claimedEffect = true;
    return undefined;
  });
  const ctx = {
    secrets,
    context: { signal: runAbort.signal },
    state: options.state ?? {},
    deps: { prisma, messaging: { hasIdentity: async () => false, surface } },
    run: {
      id: "run-1",
      spaceId: "space-1",
      botId: "bot-1",
      userId: options.requester ?? "user-1",
      sourceMessageId: "msg-in-1",
      delegatedFromRunId: null,
    },
    bot: { id: "bot-1", userId: "user-1", name: "Assistant" },
    thread: { id: "thread-1" },
    source: { conversationThreadId: "thread-1", messagingChannelRun: !(options.owner ?? true) },
  } as unknown as RunContext;
  const toolCall = {
    name,
    args,
    effectKey,
    applied: { effect: { id: effectKey, status: "intended" } },
    claimedEffect: options.claimedEffect ?? false,
    claimOrReturn,
    finish: (result: unknown) => {
      effects.set(effectKey, { status: "completed", result });
      return result;
    },
  } as unknown as ToolCall;
  return teamChatTools[name]!(ctx, toolCall);
}

const claimOrReturn = vi.fn<(from: string) => Promise<unknown>>();
/** Each call's effect by its key, as the gate records it. */
let effects: Map<string, { status: string; result?: unknown }>;
/** Calls made in the test so far. */
let calls: number;
/** Space roles by user. */
let spaceRoles: Record<string, string>;
let secrets: string[];
let runAbort: AbortController;

const NOT_YOURS = "Only the person this post was written for or the bot's owner can delete it.";

beforeEach(() => {
  clock = 0;
  claimOrReturn.mockReset();
  effects = new Map();
  calls = 0;
  spaceRoles = { "user-1": "owner", "user-2": "member", "user-3": "owner" };
  secrets = [];
  runAbort = new AbortController();
  failure = new Error("chat app unavailable");
  afterCall = () => undefined;
  conversations[0]!.conversationId = "slack:C1";
  runs = [];
  runLookups = 0;
  originLookups = 0;
  failAfter = {};
  capabilities = { broadcastReply: true, messageLinks: true, deleteOwnMessage: true };
  sends = [];
  deleted = [];
  externalMessages = [
    received({ id: "em-1", providerEventId: "1.001", senderId: "U1", runId: "run-1" }),
    received({ id: "em-2", providerEventId: "1.002", senderId: "U2", threadMessageId: "msg-in-2" }),
    received({ id: "em-other", externalConversationId: "conv-2", providerEventId: "9.001" }),
  ];
  outbound = [
    sent({
      id: "out-u2",
      idempotencyKey: "external-message:em-2",
      providerHandle: "3.001",
      sourceMessageId: "reply-2",
    }),
    sent({ id: "out-u1", idempotencyKey: "external-message:em-1", providerHandle: "3.002" }),
    sent({ id: "out-u1b", idempotencyKey: "external-message:em-1:2", providerHandle: "3.003" }),
    sent({
      id: "out-elsewhere",
      idempotencyKey: "external-message:em-other",
      threadId: "slack:C2:9.001",
      sourceMessageId: "reply-9",
      providerHandle: "9.002",
    }),
  ];
});

describe(BROADCAST_TEAM_CHAT_REPLY, () => {
  it("shows only the first part in the channel, records every part, and links the reply", async () => {
    const result = await call(BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped it all today" });

    expect(
      sends.map(({ threadId, body, broadcastToChannel }) => [threadId, body, broadcastToChannel]),
    ).toEqual([
      ["slack:C1:1.001", "Shipped it", true],
      ["slack:C1:1.001", " all today", false],
    ]);
    expect(sends.map((send) => send.botName)).toEqual(["Assistant", "Assistant"]);
    const recorded = outbound.slice(4);
    expect(recorded).toMatchObject([
      { kind: "team", status: "sent", providerHandle: "2.001", sourceMessageId: "msg-in-1" },
      { kind: "team", status: "sent", providerHandle: "2.002", sourceMessageId: "msg-in-1" },
    ]);
    expect(result).toEqual({
      ok: true,
      message_id: recorded[0]!.id,
      permalink: "https://chat.example/slack:C1:1.001/2.001",
    });
  });

  it("shares every one of repeated identical calls, each split into parts", async () => {
    for (const effectKey of ["effect-1", "effect-1:1", "effect-1:2"])
      expect(
        await call(BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped it all today" }, { effectKey }),
      ).toMatchObject({ ok: true });
    expect(sends.filter((send) => send.broadcastToChannel)).toHaveLength(3);
    expect(sends).toHaveLength(6);
  });

  it("finishes a partly sent reply when the same call is replayed", async () => {
    const args = { message: "Shipped it all today" };
    failAfter.send = 1;
    expect(await call(BROADCAST_TEAM_CHAT_REPLY, args, { effectKey: "e1" })).toMatchObject({
      ok: true,
      partial: true,
    });
    failAfter = {};
    const replay = await call(BROADCAST_TEAM_CHAT_REPLY, args, { effectKey: "e1" });
    expect(replay).toMatchObject({ ok: true });
    expect(replay).not.toHaveProperty("partial");
    expect(sends.map((send) => send.body)).toEqual(["Shipped it", " all today"]);
  });

  it("sends nothing again when the same call is replayed", async () => {
    const first = await call(
      BROADCAST_TEAM_CHAT_REPLY,
      { message: "Shipped" },
      { effectKey: "e1" },
    );
    const again = await call(
      BROADCAST_TEAM_CHAT_REPLY,
      { message: "Shipped" },
      { effectKey: "e1" },
    );
    expect(sends).toHaveLength(1);
    expect(again).toEqual(first);
  });

  it.each([
    ["a message outside a thread", { replyThreadId: null }],
    ["a message the bot only overheard", { kind: "ambient" }],
    ["another bot's message", { senderIsBot: true }],
  ])("refuses to share a reply to %s", async (_label, waking) => {
    Object.assign(externalMessages[0]!, waking);
    expect(await call(BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped" })).toHaveProperty("error");
    expect(sends).toEqual([]);
  });

  it.each([
    [BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped" }],
    [DELETE_TEAM_CHAT_MESSAGE, {}],
  ])("%s returns what an earlier attempt settled without acting again", async (name, args) => {
    const prior = { ok: true, settled: "before" };
    expect(await call(name, args, { prior })).toBe(prior);
    expect(claimOrReturn).toHaveBeenCalledExactlyOnceWith("intended");
    expect(sends).toEqual([]);
    expect(deleted).toEqual([]);
  });

  it.each([
    [BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped" }],
    [DELETE_TEAM_CHAT_MESSAGE, {}],
  ])(
    "%s acts on an effect the gate already claimed without claiming it again",
    async (name, args) => {
      expect(await call(name, args, { claimedEffect: true })).toMatchObject({ ok: true });
      expect(claimOrReturn).not.toHaveBeenCalled();
    },
  );

  it("marks the run answered once the reply is shared", async () => {
    const state: Record<string, unknown> = {};
    await call(BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped" }, { state });
    expect(state.teamChatBroadcastSent).toBe(true);
  });

  it("never posts or stores a run secret", async () => {
    secrets = ["sk-secret-value"];
    await call(BROADCAST_TEAM_CHAT_REPLY, { message: "key sk-secret-value" });
    expect(sends.map((send) => send.body).join("")).not.toContain("sk-secret-value");
    expect(outbound.at(-1)!.body).not.toContain("sk-secret-value");
  });

  it("reports a send the chat app refused as a failure", async () => {
    failAfter.send = 0;
    failure = new MessagingSendError(new Error("not_in_channel"), {
      permanent: true,
      retryAfterMs: null,
    });
    expect(await call(BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped" })).toEqual({
      error: "The chat app rejected sharing that reply.",
    });
    failAfter.send = 1;
    expect(
      await call(
        BROADCAST_TEAM_CHAT_REPLY,
        { message: "Shipped it all today" },
        { effectKey: "e2" },
      ),
    ).toMatchObject({ ok: true, partial: true });
    expect(sends).toHaveLength(1);
  });

  it("reports a send that may have gone out as uncertain", async () => {
    failAfter.send = 0;
    expect(await call(BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped" })).toEqual({
      uncertain: true,
      error:
        "Could not confirm whether the reply was shared to the channel. Check the channel before trying again.",
    });
  });

  it("posts nothing more once the run is cancelled", async () => {
    afterCall = () => runAbort.abort();
    const state: Record<string, unknown> = {};
    expect(
      await call(BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped it all today" }, { state }),
    ).toMatchObject({ ok: true, partial: true });
    expect(sends).toHaveLength(1);
    expect(state.teamChatBroadcastSent).toBe(true);
  });

  it("marks the run answered once the first part is out, though a later part fails", async () => {
    failAfter.send = 1;
    const state: Record<string, unknown> = {};
    expect(
      await call(BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped it all today" }, { state }),
    ).toMatchObject({ ok: true, partial: true });
    expect(state.teamChatBroadcastSent).toBe(true);
  });

  it("reports a reply as shared when it is out but could not be recorded", async () => {
    vi.spyOn(prisma.messagingOutbound, "upsert").mockRejectedValueOnce(new Error("db down"));
    const state: Record<string, unknown> = {};
    expect(await call(BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped" }, { state })).toEqual({
      ok: true,
      permalink: "https://chat.example/slack:C1:1.001/2.001",
    });
    expect(sends).toHaveLength(1);
    expect(state.teamChatBroadcastSent).toBe(true);
  });

  it("refuses where the chat app cannot share a thread reply", async () => {
    capabilities.broadcastReply = false;
    expect(await call(BROADCAST_TEAM_CHAT_REPLY, { message: "Shipped" })).toHaveProperty("error");
    expect(sends).toEqual([]);
  });
});

describe(GET_TEAM_CHAT_MESSAGE_LINK, () => {
  it("links the message the run answers by default", async () => {
    expect(await call(GET_TEAM_CHAT_MESSAGE_LINK)).toEqual({
      ok: true,
      permalink: "https://chat.example/slack:C1:1.001/1.001",
    });
  });

  it.each([
    ["a received message by its chat message id", "msg-in-2", "1.002"],
    ["a message the bot sent", "out-u2", "3.001"],
  ])("links %s in this conversation", async (_label, messageId, handle) => {
    expect(await call(GET_TEAM_CHAT_MESSAGE_LINK, { message_id: messageId })).toEqual({
      ok: true,
      permalink: `https://chat.example/slack:C1:1.001/${handle}`,
    });
  });

  it("links a bot reply by the chat message it delivered, at its first part", async () => {
    expect(await call(GET_TEAM_CHAT_MESSAGE_LINK, { message_id: "reply-1" })).toEqual({
      ok: true,
      permalink: "https://chat.example/slack:C1:1.001/3.002",
    });
  });

  it("reports a chat app failure without throwing", async () => {
    failAfter.link = 0;
    expect(await call(GET_TEAM_CHAT_MESSAGE_LINK)).toEqual({
      error: "The chat app could not link that message.",
    });
  });

  it.each([
    ["received", "em-other"],
    ["sent", "out-elsewhere"],
  ])("never links a message %s in another conversation", async (_label, messageId) => {
    expect(await call(GET_TEAM_CHAT_MESSAGE_LINK, { message_id: messageId })).toEqual({
      error: "No such message in this conversation.",
    });
  });
});

describe(DELETE_TEAM_CHAT_MESSAGE, () => {
  it("deletes the owner's latest reply with all its parts, keeping them sent", async () => {
    expect(await call(DELETE_TEAM_CHAT_MESSAGE)).toEqual({ ok: true, deleted_count: 2 });
    expect(deleted).toEqual([
      ["slack:C1:1.001", "3.003"],
      ["slack:C1:1.001", "3.002"],
    ]);
    expect(outbound.filter((row) => row.providerHandle === "")).toEqual([
      expect.objectContaining({ id: "out-u1", status: "sent" }),
      expect.objectContaining({ id: "out-u1b", status: "sent" }),
    ]);
  });

  it("deletes one named post for the owner, and never the same one twice", async () => {
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "out-u2" })).toEqual({
      ok: true,
      deleted_count: 1,
    });
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "out-u2" })).toHaveProperty("error");
    expect(deleted).toEqual([["slack:C1:1.001", "3.001"]]);
  });

  it.each([
    ["a message someone else wrote", "em-2"],
    ["a post in another conversation", "out-elsewhere"],
  ])("refuses %s", async (_label, messageId) => {
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: messageId })).toHaveProperty("error");
    expect(deleted).toEqual([]);
  });

  it("lets the person a post was written for delete it", async () => {
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, {}, { owner: false })).toEqual({
      ok: true,
      deleted_count: 2,
    });
    expect(deleted.map(([, handle]) => handle)).toEqual(["3.003", "3.002"]);
  });

  it("refuses a teammate a post written for someone else, and picks only their own by default", async () => {
    expect(
      await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "out-u2" }, { owner: false }),
    ).toEqual({
      error: NOT_YOURS,
    });
    outbound = outbound.filter((row) => row.id === "out-u2");
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, {}, { owner: false })).toHaveProperty("error");
    expect(deleted).toEqual([]);
  });

  it.each([
    ["overheard", { kind: "ambient" }],
    ["from another bot", { senderIsBot: true }],
  ])("refuses a teammate whose message was %s", async (_label, waking) => {
    Object.assign(externalMessages[0]!, waking);
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, {}, { owner: false })).toHaveProperty("error");
    expect(deleted).toEqual([]);
  });

  it("deletes a whole reply named by the chat message it delivered", async () => {
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "reply-1" })).toEqual({
      ok: true,
      deleted_count: 2,
    });
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "reply-2" })).toEqual({
      ok: true,
      deleted_count: 1,
    });
    expect(deleted.map(([, handle]) => handle)).toEqual(["3.003", "3.002", "3.001"]);
  });

  it("reports a chat app failure without throwing, and which parts were deleted", async () => {
    failAfter.delete = 1;
    expect(await call(DELETE_TEAM_CHAT_MESSAGE)).toEqual({
      ok: true,
      deleted_count: 1,
      partial: true,
      error: "Could not delete every part of that message.",
    });
    failAfter.delete = 0;
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "out-u2" })).toEqual({
      error: "The chat app could not delete that message.",
    });
  });

  it("traces a delegated run's reply back to the person whose message started it", async () => {
    runs = [{ id: "run-helper", delegatedFromRunId: "run-1", sourceMessage: null }];
    outbound.push(
      sent({
        id: "out-helper",
        idempotencyKey: "team-chat-run:run-helper",
        providerHandle: "4.001",
      }),
    );
    expect(
      await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "out-helper" }, { owner: false }),
    ).toEqual({ ok: true, deleted_count: 1 });
  });

  it("stops tracing at a loop in the runs that asked", async () => {
    runs = [
      { id: "run-a", delegatedFromRunId: "run-b", sourceMessage: null },
      { id: "run-b", delegatedFromRunId: "run-a", sourceMessage: null },
    ];
    outbound.push(
      sent({ id: "out-loop", idempotencyKey: "team-chat-run:run-a", providerHandle: "4.002" }),
    );
    expect(
      await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "out-loop" }, { owner: false }),
    ).toEqual({ error: NOT_YOURS });
    expect(runLookups).toBe(2);
  });

  it("finds no posts in a conversation whose id names no channel", async () => {
    conversations[0]!.conversationId = "slack";
    expect(await call(DELETE_TEAM_CHAT_MESSAGE)).toHaveProperty("error");
    expect(deleted).toEqual([]);
  });

  it("stops deleting parts once the run is cancelled", async () => {
    afterCall = () => runAbort.abort();
    expect(await call(DELETE_TEAM_CHAT_MESSAGE)).toMatchObject({
      ok: true,
      deleted_count: 1,
      partial: true,
    });
    expect(deleted).toHaveLength(1);
  });

  it.each([
    ["overheard", { kind: "ambient" }],
    ["picked from overheard talk", { batchContext: "Recent talk" }],
  ])("lets only the owner delete a post made from a message %s", async (_label, origin) => {
    // The bystander is the person now asking.
    Object.assign(externalMessages[1]!, { senderId: "U1", ...origin });
    expect(
      await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "out-u2" }, { owner: false }),
    ).toEqual({ error: NOT_YOURS });
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "out-u2" })).toEqual({
      ok: true,
      deleted_count: 1,
    });
  });

  it.each([
    ["with its parts split across a page", 49],
    ["behind a full page of newer posts", 60],
  ])("finds a requester's reply %s, and deletes every part", async (_label, newer) => {
    for (let index = 0; index < newer; index += 1)
      outbound.push(
        sent({
          id: `out-noise-${index}`,
          idempotencyKey: `external-message:em-2:${index + 2}`,
          providerHandle: `5.${index}`,
          sourceMessageId: "reply-2",
        }),
      );
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, {}, { owner: false })).toEqual({
      ok: true,
      deleted_count: 2,
    });
    expect(deleted.map(([, handle]) => handle)).toEqual(["3.003", "3.002"]);
  });

  it("deletes only the newer of two identical shares", async () => {
    outbound = [];
    await call(
      BROADCAST_TEAM_CHAT_REPLY,
      { message: "Shipped it all today" },
      { effectKey: "effect-1" },
    );
    // The repeat gets only its first part out.
    failAfter.send = 1;
    await call(
      BROADCAST_TEAM_CHAT_REPLY,
      { message: "Shipped it all today" },
      { effectKey: "effect-1:1" },
    );
    expect(await call(DELETE_TEAM_CHAT_MESSAGE)).toEqual({ ok: true, deleted_count: 1 });
    expect(deleted.map(([, handle]) => handle)).toEqual(["2.003"]);
  });

  it("tells who a page of posts was written for in a few reads", async () => {
    runs = [
      { id: "run-helper", delegatedFromRunId: "run-mid", sourceMessage: null },
      { id: "run-mid", delegatedFromRunId: "run-1", sourceMessage: null },
    ];
    externalMessages.push(
      received({ id: "em-overheard", providerEventId: "1.003", senderId: "U1", kind: "ambient" }),
    );
    outbound.push(
      sent({
        id: "out-helper",
        idempotencyKey: "team-chat-run:run-helper",
        providerHandle: "6.001",
      }),
      sent({
        id: "out-overheard",
        idempotencyKey: "external-message:em-overheard",
        providerHandle: "6.002",
      }),
    );
    for (let index = 0; index < 40; index += 1)
      outbound.push(
        sent({
          id: `out-noise-${index}`,
          idempotencyKey: `external-message:em-2:${index + 2}`,
          providerHandle: `5.${index}`,
          sourceMessageId: "reply-2",
        }),
      );
    originLookups = 0;
    runLookups = 0;
    expect(await call(DELETE_TEAM_CHAT_MESSAGE, {}, { owner: false })).toEqual({
      ok: true,
      deleted_count: 1,
    });
    expect(deleted.map(([, handle]) => handle)).toEqual(["6.001"]);
    // The waking message, the posts' origins, then one read of each level of the run chain.
    expect(originLookups + runLookups).toBeLessThanOrEqual(8);
  });

  it.each([
    ["a Space member", "user-2", { error: NOT_YOURS }],
    ["the bot's creator", "user-1", { ok: true, deleted_count: 1 }],
    ["another owner of the Space", "user-3", { ok: true, deleted_count: 1 }],
  ])(
    "from an app run on the linked thread, lets %s delete another person's post accordingly",
    async (_label, requester, result) => {
      expect(await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "out-u2" }, { requester })).toEqual(
        result,
      );
    },
  );

  it("refuses a requester in a batched turn a post written for someone else", async () => {
    // The batch woke the run on another member's message; its sender cannot act for the batch.
    Object.assign(externalMessages[0]!, { senderId: "U2", batchContext: "U1 and U2 asked" });
    expect(
      await call(DELETE_TEAM_CHAT_MESSAGE, { message_id: "out-u2" }, { owner: false }),
    ).toEqual({ error: NOT_YOURS });
    expect(deleted).toEqual([]);
  });
});

describe(REPLY_BUSINESS_CHAT, () => {
  it("sends to a Telegram Business conversation and marks the run answered", async () => {
    Object.assign(conversations[0]!, {
      conversationId: "slack:biz:conn-1:222",
      externalKey: "222",
      displayName: "Bob",
    });
    externalMessages[0]!.replyThreadId = null;
    const state: { teamChatBroadcastSent?: boolean } = {};

    const result = await call(
      REPLY_BUSINESS_CHAT,
      { to: "Bob(222)", message: "Yes, 2pm works." },
      { state },
    );

    expect(result).toEqual({ ok: true, message_id: expect.any(String) });
    expect(state.teamChatBroadcastSent).toBe(true);
    expect(sends.map(({ threadId, body }) => [threadId, body])).toEqual([
      ["slack:biz:conn-1:222", "Yes, 2pm w"],
      ["slack:biz:conn-1:222", "orks."],
    ]);
  });

  it("refuses a mismatched recipient so editing `to` cannot redirect or misrepresent a reply", async () => {
    Object.assign(conversations[0]!, {
      conversationId: "slack:biz:conn-1:222",
      externalKey: "222",
      displayName: "Bob",
    });
    externalMessages[0]!.replyThreadId = null;

    const result = await call(REPLY_BUSINESS_CHAT, { to: "@boss", message: "Hi" });
    expect(result).toEqual({
      error: "Telegram Business replies can only be sent to this conversation's contact.",
    });
    expect(sends).toEqual([]);
  });

  it("refuses non-business conversations", async () => {
    const result = await call(REPLY_BUSINESS_CHAT, { message: "Hi" });
    expect(result).toHaveProperty("error");
    expect(sends).toEqual([]);
  });
});
