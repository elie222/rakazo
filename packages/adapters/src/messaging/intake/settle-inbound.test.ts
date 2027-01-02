import type { PrismaClient, SendUserMessageInput, SendUserMessageResult } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  inboundAttachmentRefusal,
  settleInboundMessage,
  unavailableFileLine,
} from "./settle-inbound.js";

const maxBytes = 8;

describe("inboundAttachmentRefusal", () => {
  it("lets an unnamed Teams image reported as image/* through to download", () => {
    expect(
      inboundAttachmentRefusal({ name: "image", mimeType: "image/*" }, maxBytes),
    ).toBeUndefined();
    expect(
      inboundAttachmentRefusal({ name: "image", mimeType: "image/*; charset=binary" }, maxBytes),
    ).toBeUndefined();
  });

  it("still refuses an image/* file whose reported size is over the limit", () => {
    expect(
      inboundAttachmentRefusal({ name: "image", mimeType: "image/*", size: 9 }, maxBytes),
    ).toBe("too large");
  });
});

describe("settleInboundMessage backup path", () => {
  it("does not mark a missing image/* file unsupported only because of image/*", async () => {
    const sendUserMessage = vi.fn(
      async (_input: SendUserMessageInput): Promise<SendUserMessageResult> => ({
        messageId: "msg-1",
        seq: 1,
        taskId: null,
        runId: null,
      }),
    );
    const prisma = {
      messagingIdentity: {
        findUnique: vi.fn(async () => ({
          id: "identity-1",
          userId: "user-1",
          spaceId: "space-1",
          botId: "bot-1",
        })),
      },
      user: { findUnique: vi.fn(async () => null) },
      thread: {
        findFirst: vi.fn(async () => ({
          id: "thread-1",
          bot: { conversationMode: "shared" },
        })),
      },
      artifact: { findMany: vi.fn(async () => []) },
      message: { findFirst: vi.fn(async () => null) },
      messagingOutbound: { findFirst: vi.fn(async () => null) },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
    } as unknown as PrismaClient;

    await settleInboundMessage(
      {
        prisma,
        events: { sendUserMessage },
        jobs: {
          enqueue: vi.fn(),
          releaseFollowersIn: vi.fn(async () => undefined),
        },
        delivery: { record: vi.fn(async () => undefined) },
        maxUploadSizeBytes: maxBytes,
      },
      {
        provider: "teams",
        handle: "message-1",
        identityId: "identity-1",
        spaceId: "space-1",
        botId: "bot-1",
        receivedAt: 0,
        text: "what is this",
        attachments: [{ name: "image", mimeType: "image/*" }],
      },
    );

    expect(sendUserMessage).toHaveBeenCalledOnce();
    const body = sendUserMessage.mock.calls[0]?.[0].blocks[0];
    expect(body).toMatchObject({ kind: "text" });
    const text = body && "text" in body ? body.text : "";
    expect(text).not.toContain("unsupported type");
    expect(text).toContain(unavailableFileLine("image", "not received"));
  });
});
