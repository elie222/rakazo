import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { requestPassedOnByOwner } from "./bot-messages.js";

type FakeRun = {
  id: string;
  trigger: string;
  userId: string;
  botId: string;
  botOwnerId?: string;
  sourceMessageId: string | null;
  sourceRole?: string;
};

/** Two bots of one owner and one of someone else, wired the way messageBot and the agent connection write them. */
type RunMessage = {
  id: string;
  runId: string;
  threadId: string;
  seq: number;
  role: string;
  authorUserId: string | null;
  clientNonce: string | null;
  blocks: unknown[];
};

function world(runs: FakeRun[], messages: Record<string, unknown>, runMessages: RunMessage[] = []) {
  const prisma = {
    message: {
      findUnique: async ({ where }: { where: { id: string } }) => messages[where.id] ?? null,
      findFirst: async ({
        where,
      }: {
        where: { runId: string; threadId: string; role: string; seq: { lt: number } };
      }) =>
        runMessages
          .filter(
            (m) =>
              m.runId === where.runId &&
              m.threadId === where.threadId &&
              m.role === where.role &&
              m.seq < where.seq.lt,
          )
          .sort((a, b) => b.seq - a.seq)[0] ?? null,
    },
    run: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const run = runs.find((candidate) => candidate.id === where.id);
        if (!run) return null;
        return {
          ...run,
          sourceMessage: run.sourceRole ? { role: run.sourceRole } : null,
          bot: { userId: run.botOwnerId ?? run.userId },
        };
      },
    },
  };
  return prisma as unknown as PrismaClient;
}

const received = (fromBotId: string, returnToMessageId?: string, intent?: string) => ({
  blocks: [
    {
      kind: "bot_message_received",
      fromBotId,
      fromBotName: "A",
      text: "do it",
      hop: 1,
      ...(intent ? { intent } : {}),
      returnToMessageId,
    },
  ],
});
const sent = (botId: string, runId: string | null) => ({
  role: "bot",
  botId,
  runId,
  threadId: "thread-a",
  seq: 10,
});
/** A message stored the way the app's send route writes it into a run that is waiting or active. */
const typedInApp = (overrides: Partial<RunMessage> = {}): RunMessage => ({
  id: "m-typed",
  runId: "run-a",
  threadId: "thread-a",
  seq: 5,
  role: "user",
  authorUserId: "owner-1",
  clientNonce: "nonce-1",
  blocks: [{ kind: "text", text: "also do this" }],
  ...overrides,
});

const OWNER = "owner-1";
const handoff = (senderTrigger: string, senderUser = OWNER, senderRole?: string) => {
  const runs: FakeRun[] = [
    {
      id: "run-a",
      trigger: senderTrigger,
      userId: senderUser,
      botId: "bot-a",
      botOwnerId: senderUser,
      sourceMessageId: "m-0",
      sourceRole: senderRole,
    },
  ];
  const messages = { "m-in": received("bot-a", "m-out"), "m-out": sent("bot-a", "run-a") };
  return {
    runs,
    messages,
    receiving: { trigger: "bot_message", userId: OWNER, sourceMessageId: "m-in" },
  };
};

describe("requestPassedOnByOwner", () => {
  it("is true for a hand-off from a run the owner started in the app", async () => {
    const w = handoff("user");
    expect(await requestPassedOnByOwner(world(w.runs, w.messages), w.receiving, OWNER)).toBe(true);
  });

  it("is true for a hand-off from a follow-up the owner typed", async () => {
    const w = handoff("follow_up", OWNER, "user");
    expect(await requestPassedOnByOwner(world(w.runs, w.messages), w.receiving, OWNER)).toBe(true);
  });

  it("follows a chain of the owner's bots back to the app", async () => {
    const runs: FakeRun[] = [
      { id: "run-a", trigger: "user", userId: OWNER, botId: "bot-a", sourceMessageId: "m-0" },
      {
        id: "run-b",
        trigger: "bot_message",
        userId: OWNER,
        botId: "bot-b",
        sourceMessageId: "m-ab",
      },
    ];
    const messages = {
      "m-ab": received("bot-a", "m-a-out"),
      "m-a-out": sent("bot-a", "run-a"),
      "m-bc": received("bot-b", "m-b-out"),
      "m-b-out": sent("bot-b", "run-b"),
    };
    const receiving = { trigger: "bot_message", userId: OWNER, sourceMessageId: "m-bc" };
    expect(await requestPassedOnByOwner(world(runs, messages), receiving, OWNER)).toBe(true);
  });

  it("is true for a question, as for a request", async () => {
    const w = handoff("user");
    const messages = { ...w.messages, "m-in": received("bot-a", "m-out", "question") };
    expect(await requestPassedOnByOwner(world(w.runs, messages), w.receiving, OWNER)).toBe(true);
  });

  it.each(["result", "status", "fyi"])(
    "is false for a %s, which hands no work over",
    async (intent) => {
      const w = handoff("user");
      const messages = { ...w.messages, "m-in": received("bot-a", "m-out", intent) };
      expect(await requestPassedOnByOwner(world(w.runs, messages), w.receiving, OWNER)).toBe(false);
    },
  );

  it.each(["routine", "webhook", "messaging", "tickets", "spawn"])(
    "is false for a hand-off from a %s run",
    async (trigger) => {
      const w = handoff(trigger);
      expect(await requestPassedOnByOwner(world(w.runs, w.messages), w.receiving, OWNER)).toBe(
        false,
      );
    },
  );

  it("is false for a hand-off from a follow-up a bot queued", async () => {
    const w = handoff("follow_up", OWNER, "bot");
    expect(await requestPassedOnByOwner(world(w.runs, w.messages), w.receiving, OWNER)).toBe(false);
  });

  it("is false when a chain began in a routine", async () => {
    const runs: FakeRun[] = [
      { id: "run-a", trigger: "routine", userId: OWNER, botId: "bot-a", sourceMessageId: null },
      {
        id: "run-b",
        trigger: "bot_message",
        userId: OWNER,
        botId: "bot-b",
        sourceMessageId: "m-ab",
      },
    ];
    const messages = {
      "m-ab": received("bot-a", "m-a-out"),
      "m-a-out": sent("bot-a", "run-a"),
      "m-bc": received("bot-b", "m-b-out"),
      "m-b-out": sent("bot-b", "run-b"),
    };
    const receiving = { trigger: "bot_message", userId: OWNER, sourceMessageId: "m-bc" };
    expect(await requestPassedOnByOwner(world(runs, messages), receiving, OWNER)).toBe(false);
  });

  it("is false for another person's bot that an agent connection delivered", async () => {
    // The connection path stores no returnToMessageId and gives the run the target owner's user.
    const messages = { "m-in": received("bot-x") };
    const receiving = { trigger: "bot_message", userId: OWNER, sourceMessageId: "m-in" };
    expect(await requestPassedOnByOwner(world([], messages), receiving, OWNER)).toBe(false);
  });

  it("is false when the sending bot belongs to someone else", async () => {
    const w = handoff("user", OWNER);
    w.runs[0]!.botOwnerId = "owner-2";
    expect(await requestPassedOnByOwner(world(w.runs, w.messages), w.receiving, OWNER)).toBe(false);
  });

  it("is false when the sent message was written by a different bot or run", async () => {
    const w = handoff("user");
    w.messages["m-out"] = sent("bot-z", "run-a");
    expect(await requestPassedOnByOwner(world(w.runs, w.messages), w.receiving, OWNER)).toBe(false);
    w.messages["m-out"] = sent("bot-a", null);
    expect(await requestPassedOnByOwner(world(w.runs, w.messages), w.receiving, OWNER)).toBe(false);
  });

  it("is false for a run that is not a bot message or has another user", async () => {
    const w = handoff("user");
    expect(
      await requestPassedOnByOwner(
        world(w.runs, w.messages),
        { ...w.receiving, trigger: "user" },
        OWNER,
      ),
    ).toBe(false);
    expect(
      await requestPassedOnByOwner(
        world(w.runs, w.messages),
        { ...w.receiving, userId: "owner-2" },
        OWNER,
      ),
    ).toBe(false);
  });

  describe("when the owner typed into the sender's run", () => {
    // The sender run began with a bot's result, so only the typed message can make it the owner's.
    const waiting = () => handoff("bot_message");
    const check = async (typed: RunMessage[], trigger = "bot_message") => {
      const w = waiting();
      w.runs[0]!.trigger = trigger;
      (w.messages as Record<string, unknown>)["m-0"] = received("bot-z", undefined, "result");
      return requestPassedOnByOwner(world(w.runs, w.messages, typed), w.receiving, OWNER);
    };

    it("is true for a message typed in the app before the hand-off", async () => {
      expect(await check([typedInApp()])).toBe(true);
    });

    it.each(["routine", "webhook", "messaging"])(
      "is false in a %s run, whatever is typed into it",
      async (trigger) => {
        expect(await check([typedInApp()], trigger)).toBe(false);
      },
    );

    it("is false without a typed message", async () => {
      expect(await check([])).toBe(false);
    });

    it("is false when the message came from a chat app", async () => {
      expect(await check([typedInApp({ clientNonce: "messaging:telegram:42" })])).toBe(false);
      expect(
        await check([
          typedInApp({
            blocks: [{ kind: "channel_message", channelId: "c1", fromAddress: "a" }],
          }),
        ]),
      ).toBe(false);
    });

    it("is false when the newest message is a bot's hand-off", async () => {
      const received2 = typedInApp({
        id: "m-bot",
        seq: 6,
        authorUserId: null,
        clientNonce: null,
        blocks: [{ kind: "bot_message_received", fromBotId: "bot-z", text: "x", hop: 1 }],
      });
      expect(await check([typedInApp(), received2])).toBe(false);
      // Even one that carries the owner as author is not a typed message.
      expect(await check([{ ...received2, authorUserId: OWNER }])).toBe(false);
    });

    it("is false when the message was typed after the hand-off", async () => {
      expect(await check([typedInApp({ seq: 11 })])).toBe(false);
    });

    it("is false when another person typed it", async () => {
      expect(await check([typedInApp({ authorUserId: "member-2" })])).toBe(false);
      expect(await check([typedInApp({ authorUserId: null })])).toBe(false);
    });

    it("is false for a message of another run or thread", async () => {
      expect(await check([typedInApp({ runId: "run-other" })])).toBe(false);
      expect(await check([typedInApp({ threadId: "thread-other" })])).toBe(false);
    });

    it("still declines a result, which hands no work over", async () => {
      const w = waiting();
      const messages = { ...w.messages, "m-in": received("bot-a", "m-out", "result") };
      expect(
        await requestPassedOnByOwner(world(w.runs, messages, [typedInApp()]), w.receiving, OWNER),
      ).toBe(false);
    });
  });
});
