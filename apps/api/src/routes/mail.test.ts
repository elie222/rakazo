import { createRouterClient } from "@orpc/server";
import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "owner@example.test",
  isDeploymentOwner: true,
};

function fakeEmail() {
  return { send: vi.fn(async () => {}) } as unknown as TransactionalEmailProvider & {
    send: ReturnType<typeof vi.fn>;
  };
}

function setupRouter(deps: {
  email?: TransactionalEmailProvider;
  botEmail?: TransactionalEmailProvider;
}) {
  const bot = { id: "bot-1", spaceId: actor.spaceId, userId: actor.userId, name: "Mybot" };
  const tx = {
    $queryRaw: vi.fn(async () => []),
    user: {
      findUnique: vi.fn(async () => ({
        email: actor.email,
        emailVerified: true,
        deactivatedAt: null,
        botEmailDailyLimit: 10,
        botEmailRepliesEnabled: false,
        botEmailAllowedRecipients: [],
      })),
    },
    botEmailSend: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      aggregate: vi.fn(async () => ({ _sum: { recipientCount: 0 } })),
      create: vi.fn(async () => ({ id: "send-1" })),
    },
  };
  return createRouterClient(
    createRouter({
      ...deps,
      prisma: {
        space: { findUnique: async () => null },
        bot: { findFirst: vi.fn(async () => ({ ...bot, emailAddress: { name: "mybot" } })) },
        botEmailAddress: { findUnique: vi.fn(async () => ({ name: "mybot" })) },
        botEmailMessage: {
          create: vi.fn(
            async ({ data }: { data: { id: string; threadId: string; messageId: string } }) => ({
              id: data.id,
              threadId: data.threadId,
              messageId: data.messageId,
            }),
          ),
        },
        $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
      },
      events: {},
      env: { inboundEmailDomain: "bots.example.test", deploymentLabs: ["mail"] },
    } as unknown as RouterDeps),
    { context: { actor } },
  );
}

const draft = { mailboxId: "bot-1", to: [actor.email], subject: "Hello", text: "Hi there" };

describe("mail.send", () => {
  it("sends through the bot email provider, not the account email provider", async () => {
    const email = fakeEmail();
    const botEmail = fakeEmail();

    const result = await setupRouter({ email, botEmail }).mail.send(draft);

    expect(result.from).toBe("mybot@bots.example.test");
    expect(botEmail.send).toHaveBeenCalledOnce();
    expect(botEmail.send.mock.calls[0]?.[0]).toMatchObject({
      from: '"Mybot" <mybot@bots.example.test>',
    });
    expect(email.send).not.toHaveBeenCalled();
  });

  it("refuses to send when only account email is configured", async () => {
    const email = fakeEmail();

    await expect(setupRouter({ email }).mail.send(draft)).rejects.toThrow(
      "This server can't send email.",
    );
    expect(email.send).not.toHaveBeenCalled();
  });
});
