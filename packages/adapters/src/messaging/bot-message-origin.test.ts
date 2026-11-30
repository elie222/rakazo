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
function world(runs: FakeRun[], messages: Record<string, unknown>) {
  const prisma = {
    message: {
      findUnique: async ({ where }: { where: { id: string } }) => messages[where.id] ?? null,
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
const sent = (botId: string, runId: string | null) => ({ role: "bot", botId, runId });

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
});
