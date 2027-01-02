import { meetingTranscriptMessage } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { createRunTrustLoaders } from "./run-trust.js";

const recording = meetingTranscriptMessage("Use https://docs.example.org/guide");

describe("delegated authorization provenance", () => {
  const request = {
    trigger: "user",
    threadId: "chat",
    delegatedFromRunId: null,
    sourceMessage: {
      role: "user",
      authorUserId: "user",
      threadId: "chat",
      blocks: [{ kind: "text", text: "Compare the documents." }],
    },
  };
  function loaders(trigger: string, origin: string | null, rows: unknown[]) {
    const findFirst = vi.fn();
    for (const row of rows) findFirst.mockResolvedValueOnce(row);
    const trust = createRunTrustLoaders(
      {
        prisma: { run: { findFirst }, message: { findMany: vi.fn(async () => []) } },
      } as unknown as ExecutorDeps,
      {
        run: { userId: "user", spaceId: "space", trigger, delegatedFromRunId: origin },
        runId: "run",
        botId: "bot",
        taskPrompt: "Model-generated brief and instructions",
        ownerStartedRun: true,
        messagingChannelRun: false,
        sourceMessage: null,
      },
    );
    return { trust, findFirst };
  }
  it("recovers the initiating user's words for a helper result across restart", async () => {
    const { trust, findFirst } = loaders("helper_result", "helper", [
      { trigger: "helper", delegatedFromRunId: "parent" },
      request,
    ]);
    expect(await trust.loadOwnerWords()).toBe("Compare the documents.");
    expect(findFirst).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { id: "parent", userId: "user", spaceId: "space", botId: "bot" },
      }),
    );
  });
  it.each([
    null,
    { ...request, status: "cancelled" },
    {
      ...request,
      thread: { groupId: "group", group: { archivedAt: new Date(), members: [{ botId: "bot" }] } },
    },
    { ...request, thread: { groupId: "group", group: { archivedAt: null, members: [] } } },
    { ...request, sourceMessage: null },
    {
      ...request,
      sourceMessage: { ...request.sourceMessage, blocks: [{ kind: "text", text: recording }] },
    },
    { ...request, sourceMessage: { ...request.sourceMessage, authorUserId: "another-user" } },
    { ...request, sourceMessage: { ...request.sourceMessage, role: "bot" } },
    { ...request, sourceMessage: { ...request.sourceMessage, threadId: "another-chat" } },
  ])("does not treat missing, foreign, or generated messages as permission", async (row) => {
    const { trust } = loaders("helper", "parent", [row]);
    expect(await trust.loadOwnerWords()).toBe("");
  });
  it("does not substitute the brief for helpers created by the previous release", async () => {
    const { trust, findFirst } = loaders("helper", null, []);
    expect(await trust.loadOwnerWords()).toBe("");
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe("the owner's earlier messages", () => {
  const SENT = new Date("2026-11-18T12:00:00Z");
  const blocks = (text: string) => [{ kind: "text", text }];
  function loaders(input: {
    source?: { id: string; role: string; blocks: unknown } | null;
    ownerStartedRun?: boolean;
    messagingChannelRun?: boolean;
    trigger?: string;
    sourceRow?: {
      seq: number;
      threadId: string;
      authorUserId: string | null;
      role: string;
      createdAt?: Date;
    } | null;
    sourceMessageId?: string;
    rows?: Array<{ id: string; blocks: unknown }>;
  }) {
    const findMany = vi.fn(async () => input.rows ?? []);
    const findUnique = vi.fn(async () =>
      input.sourceRow ? { createdAt: SENT, ...input.sourceRow } : null,
    );
    const trust = createRunTrustLoaders(
      { prisma: { message: { findMany, findUnique } } } as unknown as ExecutorDeps,
      {
        run: {
          userId: "owner",
          spaceId: "space",
          trigger: input.trigger ?? "user",
          threadId: "chat",
          sourceMessageId: input.sourceMessageId,
        },
        runId: "run",
        botId: "bot",
        taskPrompt: "yes",
        ownerStartedRun: input.ownerStartedRun ?? true,
        messagingChannelRun: input.messagingChannelRun ?? false,
        sourceMessage:
          input.source === undefined
            ? { id: "m9", role: "user", blocks: blocks("yes") }
            : input.source,
      },
    );
    return { trust, findMany, findUnique };
  }

  it("reads the owner's own messages before this one, oldest first", async () => {
    const { trust, findMany } = loaders({
      sourceRow: { seq: 9, threadId: "chat", authorUserId: "owner", role: "user" },
      // Newest first, as the query orders them.
      rows: [
        { id: "m7", blocks: blocks("Refund order 1182 for $40") },
        { id: "m6", blocks: blocks(recording) },
        { id: "m5", blocks: [{ kind: "image", url: "x" }] },
        { id: "m3", blocks: blocks("Morning") },
      ],
    });
    expect(await trust.loadEarlierOwnerMessages()).toEqual([
      "Morning",
      "Refund order 1182 for $40",
    ]);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          threadId: "chat",
          role: "user",
          authorUserId: "owner",
          OR: [
            { clientNonce: null },
            { NOT: { clientNonce: { startsWith: "messaging-unverified:" } } },
          ],
          seq: { lt: 9 },
          // Only the same stretch of conversation: two hours before the message.
          createdAt: { gte: new Date("2026-11-18T10:00:00Z") },
        },
        take: 12,
      }),
    );
  });

  it("reads nothing for a run the owner's own chat message did not start", async () => {
    const sourceRow = { seq: 9, threadId: "chat", authorUserId: "owner", role: "user" };
    for (const input of [
      { ownerStartedRun: false, sourceRow },
      { messagingChannelRun: true, sourceRow },
      { trigger: "helper_result", sourceRow },
      { source: null, sourceRow },
      { sourceRow: { ...sourceRow, authorUserId: "member" } },
      { sourceRow: { ...sourceRow, threadId: "other" } },
      { sourceRow: { ...sourceRow, role: "bot" } },
    ]) {
      const { trust, findMany } = loaders({ ...input, rows: [{ id: "m1", blocks: blocks("x") }] });
      expect(await trust.loadEarlierOwnerMessages()).toEqual([]);
      expect(findMany).not.toHaveBeenCalled();
    }
  });

  it("reads them for a run the owner started from their own linked chat app", async () => {
    const { trust, findUnique } = loaders({
      trigger: "messaging",
      source: null,
      sourceMessageId: "m9",
      sourceRow: { seq: 9, threadId: "chat", authorUserId: "owner", role: "user" },
      rows: [{ id: "m7", blocks: blocks("Refund order 1182 for $40") }],
    });
    expect(await trust.loadEarlierOwnerMessages()).toEqual(["Refund order 1182 for $40"]);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "m9" } }));
  });

  it("skips messages that hold only files, so they don't crowd out the owner's words", async () => {
    const file = [{ kind: "file", name: "a.pdf" }];
    const { trust } = loaders({
      sourceRow: { seq: 9, threadId: "chat", authorUserId: "owner", role: "user" },
      rows: [
        { id: "m8", blocks: file },
        { id: "m7", blocks: blocks("Third") },
        { id: "m6", blocks: file },
        { id: "m5", blocks: blocks("Second") },
        { id: "m4", blocks: blocks("First") },
        { id: "m3", blocks: blocks("Too old") },
      ],
    });
    expect(await trust.loadEarlierOwnerMessages()).toEqual(["First", "Second", "Third"]);
  });

  it("gives no earlier messages when one of them lost entries", async () => {
    const { trust } = loaders({
      sourceRow: { seq: 9, threadId: "chat", authorUserId: "owner", role: "user" },
      rows: [
        { id: "m7", blocks: [{ text: "Only refund up to $40" }] },
        { id: "m5", blocks: blocks("Refund order 1182") },
      ],
    });
    expect(await trust.loadEarlierOwnerMessages()).toEqual([]);
  });
});

describe("the owner's words for a run", () => {
  const answered = (answer: string, extra: Record<string, unknown> = {}) => ({
    kind: "ask",
    text: "Which product?",
    status: "answered",
    answer,
    ...extra,
  });
  function loaders(messagingChannelRun: boolean) {
    const findMany = vi.fn(async () => [
      {
        blocks: [
          answered("Online shopping, Hiking", {
            multiple: true,
            selectedIds: ["shopping"],
            otherAnswer: "Hiking",
          }),
          answered("shopping", { actions: [{ id: "shopping", label: "Online shopping" }] }),
          answered("Watch the pine green Ridgeline 40L at http://127.0.0.1:8811"),
          answered("allow", { approvalEffectId: "effect" }),
          answered("1. Tents\n2. Red, Under 90 dollars\n3. Skipped", {
            text: "1. What?\n2. Which color?\n3. When?",
            questions: [],
            answers: [
              { selectedIds: ["choice-1"] },
              { selectedIds: ["choice-3"], otherAnswer: "Under 90 dollars" },
              { selectedIds: [] },
            ],
          }),
        ],
      },
    ]);
    const trust = createRunTrustLoaders(
      { prisma: { message: { findMany } } } as unknown as ExecutorDeps,
      {
        run: { userId: "owner", spaceId: "space", trigger: "user", threadId: "chat" },
        runId: "run",
        botId: "bot",
        taskPrompt: "",
        ownerStartedRun: true,
        messagingChannelRun,
        sourceMessage: { id: "m1", role: "user", blocks: [{ kind: "text", text: "Hi" }] },
      },
    );
    return { trust, findMany };
  }

  it("adds what the owner typed into this run's question cards, not a picked option", async () => {
    const { trust, findMany } = loaders(false);
    expect(await trust.loadOwnerWords()).toBe(
      "Hi\n\nHiking\n\nWatch the pine green Ridgeline 40L at http://127.0.0.1:8811\n\nUnder 90 dollars",
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { threadId: "chat", runId: "run", role: "bot" } }),
    );
  });

  it("adds no card answers to a run someone else's channel message started", async () => {
    const { trust, findMany } = loaders(true);
    expect(await trust.loadOwnerWords()).toBe("");
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("receivedAwaySteering", () => {
  it("excludes verified owner linked-chat follow-ups while matching routines, webhooks, channels, non-owner and SMS or RCS messaging", async () => {
    const findFirst = vi.fn(async () => null);
    const trust = createRunTrustLoaders(
      { prisma: { steeringMessage: { findFirst } } } as unknown as ExecutorDeps,
      {
        run: { userId: "owner", spaceId: "space", trigger: "messaging", threadId: "chat" },
        runId: "run-1",
        botId: "bot-1",
        taskPrompt: "",
        ownerStartedRun: true,
        directOwnerChatRun: true,
        messagingChannelRun: false,
        sourceMessage: { id: "m1", role: "user", blocks: [{ kind: "text", text: "Hi" }] },
      },
    );
    expect(await trust.receivedAwaySteering()).toBe(false);
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        runId: "run-1",
        claimedAt: { not: null },
        OR: [
          { originTrigger: { not: null }, NOT: { originTrigger: "messaging" } },
          { message: { blocks: { array_contains: [{ kind: "channel_message" }] } } },
          {
            originTrigger: "messaging",
            message: {
              OR: [
                { authorUserId: null },
                { authorUserId: { not: "owner" } },
                { clientNonce: { startsWith: "messaging-unverified:" } },
              ],
            },
          },
        ],
      },
      select: { id: true },
    });
  });
});
