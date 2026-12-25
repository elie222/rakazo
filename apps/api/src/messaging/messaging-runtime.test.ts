import { deferred } from "@rakazo/core/test-async";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { InboundAttachmentStore } from "./inbound-attachments.js";
import { DOWNLOAD_BUDGET_FILES } from "./intake/limits.js";
import {
  createInboundAttachmentStores,
  startMessagingRuntime,
  workspaceChannelBot,
} from "./messaging-runtime.js";
import { TeamChatBridge } from "./team-chat-bridge.js";

const directMessages = vi.hoisted(() => ({
  handle: vi.fn(async () => undefined),
  prepareHandOff: vi.fn(async () => undefined),
  handOffPending: vi.fn(async () => undefined),
}));

vi.mock("./messaging-inbound.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createMessagingInboundHandler: () =>
    Object.assign(directMessages.handle, {
      prepareHandOff: directMessages.prepareHandOff,
      handOffPending: directMessages.handOffPending,
    }),
}));

describe("startMessagingRuntime", () => {
  it("makes pending settle jobs due soon once receiving stops, before the rest of the stop", async () => {
    const messaging = {
      onInbound: vi.fn(),
      stopReceiving: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
      platforms: () => [],
      acknowledge: vi.fn(),
      handleWebhook: vi.fn(),
    };
    const runtime = await startMessagingRuntime({
      app: new Hono(),
      prisma: {} as never,
      events: {} as never,
      jobs: {} as never,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: { maxUploadSizeBytes: 10, messagingOpenSignup: false } as never,
      messaging: messaging as never,
      messagingInstallations: undefined,
      delivery: {} as never,
      teamChat: {} as never,
    });

    // The app stops receiving early in its shutdown, then drains connections and runs.
    await runtime.stopReceiving();
    expect(directMessages.prepareHandOff).toHaveBeenCalled();
    expect(directMessages.handOffPending).not.toHaveBeenCalled();

    await runtime.stop();
    expect(directMessages.handOffPending).toHaveBeenCalledOnce();
    expect(directMessages.prepareHandOff.mock.invocationCallOrder[0]).toBeLessThan(
      directMessages.handOffPending.mock.invocationCallOrder[0]!,
    );
  });

  it("routes Telegram Business messages to the owner's linked bot and never to direct DM intake", async () => {
    directMessages.handle.mockClear();
    let onInbound: ((event: unknown) => Promise<void>) | undefined;
    const messaging = {
      onInbound: vi.fn((sink) => {
        onInbound = sink;
      }),
      stopReceiving: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
      platforms: () => [],
      acknowledge: vi.fn(),
      handleWebhook: vi.fn(),
    };
    const upserted: unknown[] = [];
    const prisma = {
      messagingIdentity: {
        findUnique: vi.fn(
          async ({ where }: { where: { provider_address: { address: string } } }) => {
            const users = new Map([
              ["111", "user-alice"],
              ["333", "user-carol"],
            ]);
            const userId = users.get(where.provider_address.address);
            return userId ? { userId, spaceId: "space-1", botId: "bot-alice" } : null;
          },
        ),
      },
      user: { findUnique: vi.fn(async () => ({ deactivatedAt: null })) },
      space: { findUnique: vi.fn(async () => ({ pausedAt: null })) },
      bot: {
        findFirst: vi.fn(async ({ where }: { where: { userId?: string } }) =>
          where.userId && where.userId !== "user-alice"
            ? null
            : { id: "bot-alice", spaceId: "space-1", userId: "user-alice" },
        ),
        findUnique: vi.fn(async () => ({
          id: "bot-alice",
          spaceId: "space-1",
          userId: "user-alice",
        })),
      },
      externalConversation: {
        upsert: vi.fn(async (args: unknown) => {
          upserted.push(args);
          return {
            id: "ext-conv-1",
            provider: "telegram",
            workspaceId: "biz:conn-1:bot-alice",
            externalKey: "222",
            conversationId: "telegram:biz:conn-1:222",
            displayName: "Bob",
            spaceId: "space-1",
            botId: "bot-alice",
            userId: "user-alice",
            thread: { id: "thread-bob" },
          };
        }),
      },
      externalMessage: {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async () => ({
          id: "ext-msg-1",
          externalConversationId: "ext-conv-1",
          providerEventId: "222:21",
          kind: "direct",
          senderId: "222",
          senderName: "Bob",
          senderIsBot: false,
          content: "Are you free tomorrow?",
          voiceTranscripts: null,
          replyThreadId: null,
          status: "received",
          threadMessageId: "msg-1",
        })),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };
    const jobs = { enqueueIn: vi.fn(async () => undefined) };
    const teamChat = {
      mirrorTranscript: vi.fn(async () => undefined),
      startAgentRun: vi.fn(async () => undefined),
      scheduleAmbientIn: vi.fn(async () => undefined),
      storedFiles: vi.fn(async () => ({ artifacts: [], unavailable: [] })),
    };

    const runtime = await startMessagingRuntime({
      app: new Hono(),
      prisma: prisma as never,
      events: {} as never,
      jobs: jobs as never,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: { maxUploadSizeBytes: 10, messagingOpenSignup: false } as never,
      messaging: messaging as never,
      messagingInstallations: undefined,
      delivery: {} as never,
      teamChat: teamChat as never,
    });

    // Unlinked owner is silently dropped and never hits direct DM intake.
    await onInbound?.({
      type: "message",
      provider: "telegram",
      handle: "222:20",
      threadId: "telegram:biz:conn-unknown:222",
      isDirect: true,
      from: "222",
      fromLabel: "Bob",
      businessOwnerAddress: "999",
      workspaceId: "biz:conn-unknown",
      conversationKey: "222",
      channelName: "Bob",
      participants: [],
      kind: "direct",
      replyThreadId: null,
      content: "Hello?",
      mediaUrl: null,
    });
    expect(upserted).toHaveLength(0);
    expect(directMessages.handle).not.toHaveBeenCalled();

    // A member linked to someone else's private bot never shares their customers' chats with it.
    await onInbound?.({
      type: "message",
      provider: "telegram",
      handle: "444:1",
      threadId: "telegram:biz:conn-carol:444",
      isDirect: true,
      from: "444",
      fromLabel: "Dan",
      businessOwnerAddress: "333",
      workspaceId: "biz:conn-carol",
      conversationKey: "444",
      channelName: "Dan",
      participants: [],
      kind: "direct",
      replyThreadId: null,
      content: "Is my order ready?",
      mediaUrl: null,
    });
    expect(upserted).toHaveLength(0);
    expect(directMessages.handle).not.toHaveBeenCalled();

    // Linked owner routes to their bot's external conversation.
    await onInbound?.({
      type: "message",
      provider: "telegram",
      handle: "222:21",
      threadId: "telegram:biz:conn-1:222",
      isDirect: true,
      from: "222",
      fromLabel: "Bob",
      businessOwnerAddress: "111",
      workspaceId: "biz:conn-1",
      conversationKey: "222",
      channelName: "Bob",
      participants: [],
      kind: "direct",
      replyThreadId: null,
      content: "Are you free tomorrow?",
      mediaUrl: null,
    });
    expect(upserted).toHaveLength(1);
    expect(upserted[0]).toMatchObject({
      create: {
        provider: "telegram",
        workspaceId: "biz:conn-1:bot-alice",
        externalKey: "222",
        conversationId: "telegram:biz:conn-1:222",
        displayName: "Bob",
        botId: "bot-alice",
      },
    });
    expect(teamChat.startAgentRun).toHaveBeenCalledWith("ext-msg-1", ["received"]);
    expect(directMessages.handle).not.toHaveBeenCalled();

    await runtime.stop();
  });

  it("answers Teams rooms as the server's channel bot, and drops them when there is none", async () => {
    directMessages.handle.mockClear();
    const receive = vi.spyOn(TeamChatBridge.prototype, "receive");
    vi.spyOn(TeamChatBridge.prototype, "paused").mockResolvedValue(false);
    const providers: string[] = [];
    receive.mockImplementation(async function (this: TeamChatBridge) {
      providers.push(this.providerId);
      return {} as never;
    });
    try {
      for (const teamChatBotId of [undefined, "bot-1"]) {
        let onInbound: ((event: unknown) => Promise<void>) | undefined;
        const runtime = await startMessagingRuntime({
          app: new Hono(),
          prisma: {
            messagingIdentity: { findUnique: async () => null },
            messagingChannel: { findUnique: async () => null },
          } as never,
          events: {} as never,
          jobs: {} as never,
          sandbox: {} as never,
          secrets: {} as never,
          artifacts: {} as never,
          env: { maxUploadSizeBytes: 10, messagingOpenSignup: false, teamChatBotId } as never,
          messaging: {
            onInbound: (sink: typeof onInbound) => {
              onInbound = sink;
            },
            platforms: () => [],
            describePlatform: () => ({ provider: "teams", capabilities: { teamRooms: true } }),
          } as never,
          messagingInstallations: undefined,
          delivery: {} as never,
          teamChat: {} as never,
        });
        const post = {
          type: "message",
          provider: "teams",
          handle: "1700000000001",
          threadId: "teams:room:service",
          isDirect: false,
          from: "29:sender",
          fromLabel: "Ada",
          channelName: null,
          participants: [],
          workspaceId: "tenant-1",
          conversationKey: "19:room",
          kind: "mention",
          content: "hello",
          mediaUrl: null,
        };
        await onInbound?.(post);
        await onInbound?.({ ...post, handle: "1700000000002", kind: "ambient", content: "" });
        expect(providers).toEqual(teamChatBotId ? ["teams"] : []);
        await runtime.stop();
      }
      // Neither goes to personal group linking, which would post an introduction in the room.
      expect(directMessages.handle).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("workspaceChannelBot", () => {
  it("follows the bot a channel moved to, even when read as the workspace's old bot", async () => {
    const channels = new Map([
      ["install-1:C1", "bot-new"],
      ["install-1:C3", "bot-archived"],
    ]);
    const prisma = {
      externalConversation: {
        findUnique: async ({
          where,
        }: {
          where: { provider_workspaceId_externalKey: { externalKey: string } };
        }) => {
          const botId = channels.get(where.provider_workspaceId_externalKey.externalKey);
          if (!botId) return null;
          return { botId, bot: { archivedAt: botId === "bot-archived" ? new Date() : null } };
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: { externalKey: string };
          data: { botId: string };
        }) => {
          channels.set(where.externalKey, data.botId);
          return { count: 1 };
        },
      },
    };
    const event = (conversationKey: string) => ({
      workspaceId: "T1",
      installationBotId: "bot-old",
      conversationKey,
    });
    expect(await workspaceChannelBot(prisma as never, event("install-1:C1"))).toBe("bot-new");
    // A channel the workspace has not seen yet answers as the workspace's bot.
    expect(await workspaceChannelBot(prisma as never, event("install-1:C2"))).toBe("bot-old");
    // A channel whose own bot was archived goes back to the workspace's bot.
    expect(await workspaceChannelBot(prisma as never, event("install-1:C3"))).toBe("bot-old");
    expect(channels.get("install-1:C3")).toBe("bot-old");
  });
});

describe("createInboundAttachmentStores", () => {
  it("keeps team-chat files out of the direct-message download budget", async () => {
    const stores = createInboundAttachmentStores({
      prisma: { artifact: { findFirst: vi.fn(async () => null) } } as never,
      // Nothing is kept: the test only watches which downloads start.
      artifacts: {
        put: vi.fn(async () => {
          throw new Error("not kept in this test");
        }),
      } as never,
      maxUploadSizeBytes: 10,
    });
    const store = (to: InboundAttachmentStore, name: string, fetch: () => Promise<Uint8Array>) =>
      to({
        spaceId: "space-1",
        userId: "user-1",
        botId: "bot-1",
        attachment: { name, mimeType: "image/jpeg", fetch },
        clientNonce: name,
        downloadTimeoutMs: 60_000,
      });
    // Direct-message files of unreported size fill the budget.
    const held = deferred<Uint8Array>();
    const direct = Array.from({ length: DOWNLOAD_BUDGET_FILES }, (_, index) =>
      store(stores.direct, `photo-${index}.jpg`, () => held.promise),
    );
    const nextDirect = vi.fn(async () => new Uint8Array([1]));
    const teamChat = vi.fn(async () => new Uint8Array([1]));
    const waiting = [
      store(stores.direct, "photo-next.jpg", nextDirect),
      store(stores.teamChat, "channel.jpg", teamChat),
    ];
    // Each ends in the artifact store this test leaves out.
    const ended = Promise.allSettled([...direct, ...waiting]);

    await vi.waitFor(() => expect(teamChat).toHaveBeenCalledOnce());
    expect(nextDirect).not.toHaveBeenCalled();
    held.resolve(new Uint8Array([1]));
    await ended;
    expect(nextDirect).toHaveBeenCalledOnce();
  });
});
