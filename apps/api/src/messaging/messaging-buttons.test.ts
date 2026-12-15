import type { MessagingInboundAction } from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import { createSealedBoxKey } from "@rakazo/core/node/sealed-box";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { answerMessagingButton } from "./messaging-buttons.js";

const pending = {
  kind: "ask",
  text: "Run this command?",
  approvalEffectId: "effect-1",
  status: "pending",
  actions: [
    { id: "allow", label: "Allow once" },
    { id: "always", label: "Always allow" },
    { id: "deny", label: "Deny" },
  ],
};

function setup(ask: Record<string, unknown> = pending, runStatus = "waiting_input") {
  let blocks: unknown[] = [ask];
  const stored = (where: { id: string }) =>
    where.id === "message-1"
      ? {
          id: "message-1",
          blocks,
          threadId: "thread-1",
          runId: "run-1",
          botId: "bot-1",
          thread: { spaceId: "space-1" },
        }
      : null;
  const run = {
    userId: "user-1",
    botId: "bot-1",
    status: runStatus,
    startedAt: null,
    firstResponseAt: null,
    leaseOwner: null,
  };
  // Just enough of a transaction for a tool question's answer to be written as the app writes it.
  const tx = {
    $queryRaw: vi.fn(async () => []),
    message: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => stored(where)),
      update: vi.fn(async ({ data }: { data: { blocks: unknown[] } }) => {
        blocks = data.blocks;
      }),
    },
    run: {
      findFirst: vi.fn(async () => run),
      findUnique: vi.fn(async () => run),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    thread: { update: vi.fn(async () => ({ nextEventSeq: 8 })) },
    event: {
      create: vi.fn(async ({ data }: { data: object }) => ({ ...data, createdAt: new Date() })),
    },
  };
  // Saves an answer as the app does, which may differ from the one clicked.
  const save = (answer: string) => {
    blocks = [{ ...ask, status: "answered", answer }];
  };
  const prisma = {
    message: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => stored(where)),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => stored(where)),
    },
    run: { findUnique: vi.fn(async () => run) },
    $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    // The person who installed the workspace for the bot, and a Slack user who linked their DMs.
    messagingInstallation: {
      findUnique: vi.fn(async () => ({
        ownerAddress: "T1:UINSTALLER",
        userId: "user-1",
        botId: "bot-1",
      })),
    },
    messagingIdentity: {
      findMany: vi.fn(
        async ({ where }: { where: { address: { in: string[] }; userId: string } }) =>
          where.userId === "user-1" && where.address.in.includes("T1:ULINKED")
            ? [{ address: "T1:ULINKED" }]
            : [],
      ),
    },
    user: { findUnique: vi.fn(async () => ({ deactivatedAt: null })) },
    space: { findUnique: vi.fn(async () => ({ pausedAt: null as Date | null })) },
  };
  const deps = {
    prisma: prisma as unknown as PrismaClient,
    events: {
      answerRunInput: vi.fn(async ({ answer }: { answer: string }): Promise<boolean> => {
        save(answer);
        return true;
      }),
      notify: vi.fn(async () => undefined),
    },
    jobs: { enqueue: vi.fn(async () => undefined) },
    messaging: { answerAction: vi.fn(async () => undefined) },
  };
  const click = (from: string, actionId = "allow"): MessagingInboundAction => ({
    type: "action",
    provider: "slack",
    threadId: "slack~install-1:C1:1700.1",
    handle: "T1:1700.2",
    from,
    actionId,
    value: "message-1",
    workspaceId: "T1",
    installationId: "install-1",
  });
  const replies = () =>
    deps.messaging.answerAction.mock.calls.map((call) => (call as unknown[])[1]);
  return { deps, click, replies, save, blocks: () => blocks };
}

describe("approval buttons in a chat app", () => {
  it.each(["T1:UINSTALLER", "T1:ULINKED"])(
    "answers as the run's owner when %s clicks, wakes the run and shows the answer",
    async (owner) => {
      const { deps, click, replies } = setup();
      await answerMessagingButton(deps, click(owner));

      expect(deps.events.answerRunInput).toHaveBeenCalledExactlyOnceWith({
        spaceId: "space-1",
        threadId: "thread-1",
        runId: "run-1",
        messageId: "message-1",
        answeredByUserId: "user-1",
        answer: "allow",
      });
      expect(deps.jobs.enqueue).toHaveBeenCalled();
      expect(replies()).toEqual([
        { body: "Run this command?\nAnswered: Allow once", replace: true },
      ]);
    },
  );

  it("lets the installer answer for another of their bots, such as one a channel moved to", async () => {
    const { deps, click } = setup();
    vi.mocked(deps.prisma.messagingInstallation.findUnique).mockResolvedValueOnce({
      ownerAddress: "T1:UINSTALLER",
      userId: "user-1",
      botId: "bot-default",
    } as never);
    await answerMessagingButton(deps, click("T1:UINSTALLER"));

    expect(deps.events.answerRunInput).toHaveBeenCalledOnce();
  });

  it("takes no answer in a paused space, as the app does not", async () => {
    const { deps, click, replies } = setup();
    vi.mocked(deps.prisma.space.findUnique).mockResolvedValueOnce({
      pausedAt: new Date(),
    } as never);
    await answerMessagingButton(deps, click("T1:ULINKED"));

    expect(deps.events.answerRunInput).not.toHaveBeenCalled();
    expect(replies()).toEqual([
      {
        body: "Run this command?\nThis request is no longer waiting for an answer.",
        replace: true,
      },
    ]);
  });

  it("does not show an approval that expired unanswered as denied", async () => {
    const { deps, click, replies } = setup({
      ...pending,
      status: "answered",
      answer: "deny",
      expired: true,
    });
    await answerMessagingButton(deps, click("T1:ULINKED"));

    expect(replies()).toEqual([
      {
        body: "Run this command?\nThis request is no longer waiting for an answer.",
        replace: true,
      },
    ]);
  });

  it("tells anyone else only they cannot answer, and leaves the buttons for the owner", async () => {
    const { deps, click, replies } = setup();
    await answerMessagingButton(deps, click("T1:USOMEONE"));

    expect(deps.events.answerRunInput).not.toHaveBeenCalled();
    expect(replies()).toEqual([
      { body: "Only the bot's owner can answer this request.", replace: false },
    ]);
  });

  it("shows the answer given in the app instead of answering again", async () => {
    const { deps, click, replies } = setup({ ...pending, status: "answered", answer: "deny" });
    await answerMessagingButton(deps, click("T1:ULINKED"));

    expect(deps.events.answerRunInput).not.toHaveBeenCalled();
    expect(replies()).toEqual([{ body: "Run this command?\nAnswered: Deny", replace: true }]);
  });

  it("leaves Always allow to the app, whose card shows what the rule covers", async () => {
    const { deps, click, replies } = setup();
    await answerMessagingButton(deps, click("T1:ULINKED", "always"));

    expect(deps.events.answerRunInput).not.toHaveBeenCalled();
    expect(replies()).toEqual([{ body: "Answer this request in the app.", replace: false }]);
  });

  it("shows the answer that came first when another click wins the race", async () => {
    const { deps, click, replies, save } = setup();
    deps.events.answerRunInput.mockImplementationOnce(async () => {
      save("deny");
      throw new ClientError("CONFLICT", "This request was already answered.");
    });
    await answerMessagingButton(deps, click("T1:ULINKED", "allow"));

    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
    expect(replies()).toEqual([{ body: "Run this command?\nAnswered: Deny", replace: true }]);
  });

  it("says the request no longer waits when its run has moved on", async () => {
    const { deps, click, replies } = setup();
    deps.events.answerRunInput.mockResolvedValueOnce(false);
    await answerMessagingButton(deps, click("T1:ULINKED", "deny"));

    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
    expect(replies()).toEqual([
      {
        body: "Run this command?\nThis request is no longer waiting for an answer.",
        replace: true,
      },
    ]);
  });
});

describe("question buttons in a chat app", () => {
  it("answers the bot's question with the clicked option", async () => {
    const { deps, click, replies } = setup({
      kind: "ask",
      text: "Which day?",
      status: "pending",
      actions: [
        { id: "mon", label: "Monday" },
        { id: "tue", label: "Tuesday" },
      ],
    });
    await answerMessagingButton(deps, click("T1:ULINKED", "tue"));

    expect(deps.events.answerRunInput).toHaveBeenCalledWith(
      expect.objectContaining({ answer: "tue", answeredByUserId: "user-1" }),
    );
    expect(replies()).toEqual([{ body: "Which day?\nAnswered: Tuesday", replace: true }]);
  });

  const toolQuestion = (publicKey: string) => ({
    kind: "tool_question",
    question: {
      source: "Clips",
      message: "Spend 15 credits on this clip?",
      fields: [
        {
          name: "decision",
          label: "Decision",
          required: true,
          type: "choice",
          options: [
            { value: "approve", label: "Approve" },
            { value: "deny", label: "Deny" },
          ],
        },
      ],
    },
    status: "pending",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    publicKey,
  });

  it("answers a tool's question with the clicked option, sealed to the waiting call", async () => {
    const key = createSealedBoxKey();
    const { deps, click, replies, blocks } = setup(toolQuestion(key.publicKey), "running");
    await answerMessagingButton(deps, click("T1:ULINKED", "option-0"));

    const [saved] = blocks() as [{ status: string; sealedValues: string }];
    expect(saved.status).toBe("accepted");
    expect(JSON.parse(key.open(saved.sealedValues)!)).toEqual({ decision: "approve" });
    expect(deps.events.notify).toHaveBeenCalledWith("thread-1", 7);
    expect(deps.events.answerRunInput).not.toHaveBeenCalled();
    expect(replies()).toEqual([
      {
        body: "Clips asks:\nSpend 15 credits on this clip?\nDecision\nAnswered: Approve",
        replace: true,
      },
    ]);
  });

  it("says a tool's question no longer waits once its call ended", async () => {
    const key = createSealedBoxKey();
    const { deps, click, replies } = setup(toolQuestion(key.publicKey), "completed");
    await answerMessagingButton(deps, click("T1:ULINKED", "option-1"));

    expect(deps.events.notify).not.toHaveBeenCalled();
    expect(replies()).toEqual([
      {
        body: "Clips asks:\nSpend 15 credits on this clip?\nDecision\nThis request is no longer waiting for an answer.",
        replace: true,
      },
    ]);
  });
});
