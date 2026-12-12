import type { MessagingInboundAction } from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { answerApprovalButton } from "./messaging-approval-buttons.js";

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

function setup(ask: Record<string, unknown> = pending) {
  let blocks = [ask];
  const stored = (where: { id: string }) =>
    where.id === "message-1"
      ? {
          id: "message-1",
          blocks,
          threadId: "thread-1",
          runId: "run-1",
          thread: { spaceId: "space-1" },
        }
      : null;
  // Saves an answer as the app does, which may differ from the one clicked.
  const save = (answer: string) => {
    blocks = [{ ...ask, status: "answered", answer }];
  };
  const prisma = {
    message: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => stored(where)),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => stored(where)),
    },
    run: { findUnique: vi.fn(async () => ({ userId: "user-1", botId: "bot-1" })) },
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
  return { deps, click, replies, save };
}

describe("approval buttons in a chat app", () => {
  it.each(["T1:UINSTALLER", "T1:ULINKED"])(
    "answers as the run's owner when %s clicks, wakes the run and shows the answer",
    async (owner) => {
      const { deps, click, replies } = setup();
      await answerApprovalButton(deps, click(owner));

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
    await answerApprovalButton(deps, click("T1:UINSTALLER"));

    expect(deps.events.answerRunInput).toHaveBeenCalledOnce();
  });

  it("takes no answer in a paused space, as the app does not", async () => {
    const { deps, click, replies } = setup();
    vi.mocked(deps.prisma.space.findUnique).mockResolvedValueOnce({
      pausedAt: new Date(),
    } as never);
    await answerApprovalButton(deps, click("T1:ULINKED"));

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
    await answerApprovalButton(deps, click("T1:ULINKED"));

    expect(replies()).toEqual([
      {
        body: "Run this command?\nThis request is no longer waiting for an answer.",
        replace: true,
      },
    ]);
  });

  it("tells anyone else only they cannot answer, and leaves the buttons for the owner", async () => {
    const { deps, click, replies } = setup();
    await answerApprovalButton(deps, click("T1:USOMEONE"));

    expect(deps.events.answerRunInput).not.toHaveBeenCalled();
    expect(replies()).toEqual([
      { body: "Only the bot's owner can answer this request.", replace: false },
    ]);
  });

  it("shows the answer given in the app instead of answering again", async () => {
    const { deps, click, replies } = setup({ ...pending, status: "answered", answer: "deny" });
    await answerApprovalButton(deps, click("T1:ULINKED"));

    expect(deps.events.answerRunInput).not.toHaveBeenCalled();
    expect(replies()).toEqual([{ body: "Run this command?\nAnswered: Deny", replace: true }]);
  });

  it("leaves Always allow to the app, whose card shows what the rule covers", async () => {
    const { deps, click, replies } = setup();
    await answerApprovalButton(deps, click("T1:ULINKED", "always"));

    expect(deps.events.answerRunInput).not.toHaveBeenCalled();
    expect(replies()).toEqual([{ body: "Answer this request in the app.", replace: false }]);
  });

  it("shows the answer that came first when another click wins the race", async () => {
    const { deps, click, replies, save } = setup();
    deps.events.answerRunInput.mockImplementationOnce(async () => {
      save("deny");
      throw new ClientError("CONFLICT", "This request was already answered.");
    });
    await answerApprovalButton(deps, click("T1:ULINKED", "allow"));

    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
    expect(replies()).toEqual([{ body: "Run this command?\nAnswered: Deny", replace: true }]);
  });

  it("says the request no longer waits when its run has moved on", async () => {
    const { deps, click, replies } = setup();
    deps.events.answerRunInput.mockResolvedValueOnce(false);
    await answerApprovalButton(deps, click("T1:ULINKED", "deny"));

    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
    expect(replies()).toEqual([
      {
        body: "Run this command?\nThis request is no longer waiting for an answer.",
        replace: true,
      },
    ]);
  });
});
