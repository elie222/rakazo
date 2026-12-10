import type { ToolQuestion } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { MessagingOutboundQueue } from "./messaging-outbound-queue.js";
import { toolQuestionChat } from "./tool-question-chat.js";

const confirm: ToolQuestion = {
  source: "Clips",
  message: "Spend 15 credits on this clip?",
  fields: [],
};

function setup(options: { buttons: boolean; teamChat: boolean }) {
  const prisma = {
    run: {
      findUnique: vi.fn(async () => ({
        botId: "bot-1",
        userId: "user-1",
        status: "running",
        trigger: "messaging",
        bot: { conversationMode: "shared" },
        thread: { memberUserId: null },
        externalMessage: options.teamChat
          ? {
              id: "em-1",
              status: "running",
              replyThreadId: "1700.1",
              externalConversation: { provider: "slack", conversationId: "slack:C1" },
            }
          : null,
      })),
    },
    messagingIdentity: {
      findUnique: vi.fn(async () => ({ id: "identity-1", userId: "user-1", provider: "slack" })),
    },
  } as unknown as Pick<PrismaClient, "run" | "messagingIdentity">;
  const delivery = {
    resolvePlatform: vi.fn(async () => ({ capabilities: { buttons: options.buttons } })),
    record: vi.fn(async () => undefined),
  } as unknown as Pick<MessagingOutboundQueue, "record" | "resolvePlatform"> & {
    record: ReturnType<typeof vi.fn>;
  };
  return { deps: { prisma, delivery }, delivery };
}

describe("a tool's question in a chat app", () => {
  it("posts it with its buttons in the team-chat thread the run answers in", async () => {
    const { deps, delivery } = setup({ buttons: true, teamChat: true });
    const post = await toolQuestionChat(deps, "run-1", confirm);
    await post!("message-1");

    expect(delivery.record).toHaveBeenCalledWith(
      { identityId: null, threadId: "slack:C1:1700.1" },
      [
        {
          idempotencyKey: "external-message:em-1:ask:message-1:buttons",
          kind: "team",
          threadId: "slack:C1:1700.1",
          body: "Clips asks:\nSpend 15 credits on this clip?",
          sourceMessageId: "message-1",
        },
      ],
    );
  });

  it("posts it in the owner's 1:1 chat", async () => {
    const { deps, delivery } = setup({ buttons: true, teamChat: false });
    await (await toolQuestionChat(deps, "run-1", confirm))!("message-1");

    expect(delivery.record).toHaveBeenCalledWith({ identityId: "identity-1" }, [
      expect.objectContaining({ idempotencyKey: "msg:message-1:buttons", kind: "dm" }),
    ]);
  });

  it("does not ask where there are no buttons, or what needs a form", async () => {
    expect(
      await toolQuestionChat(setup({ buttons: false, teamChat: true }).deps, "run-1", confirm),
    ).toBeUndefined();
    const text = {
      name: "note",
      label: "Note",
      required: true,
      type: "text" as const,
      maxLength: 100,
    };
    expect(
      await toolQuestionChat(setup({ buttons: true, teamChat: true }).deps, "run-1", {
        ...confirm,
        fields: [text],
      }),
    ).toBeUndefined();
  });
});
