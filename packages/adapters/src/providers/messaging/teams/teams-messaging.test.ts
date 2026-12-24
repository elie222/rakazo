import { TeamsAdapter } from "@chat-adapter/teams";
import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { ChatSdkMessagingSurface } from "../../../messaging/chat-sdk-surface.js";
import {
  messagingEnvFromProcess,
  messagingPlatformsFromEnv,
} from "../../../messaging/messaging-platforms.js";
import { resolveMessagingThreadId } from "../../../messaging/team-chat/team-chat-messaging.js";

const credentials = {
  teamsAppId: "00000000-0000-4000-8000-000000000001",
  teamsAppPassword: "fake-client-secret",
  teamsAppTenantId: "00000000-0000-4000-8000-000000000002",
};

describe("Teams messaging", () => {
  it("normalizes credentials and requires the complete single-tenant configuration", () => {
    expect(
      messagingEnvFromProcess({
        TEAMS_APP_ID: " app ",
        TEAMS_APP_PASSWORD: " secret ",
        TEAMS_APP_TENANT_ID: " tenant ",
      }),
    ).toMatchObject({ teamsAppId: "app", teamsAppPassword: "secret", teamsAppTenantId: "tenant" });
    for (const key of Object.keys(credentials)) {
      expect(messagingPlatformsFromEnv({ ...credentials, [key]: undefined })).toEqual([]);
    }
    expect(messagingPlatformsFromEnv(credentials)[0]).toMatchObject({
      provider: "teams",
      capabilities: { direct: true, groups: true, receipt: "typing", teamRooms: true },
    });
  });

  it("rejects unsigned webhook messages without delivering them", async () => {
    const surface = new ChatSdkMessagingSurface(messagingPlatformsFromEnv(credentials));
    const inbound = vi.fn();
    surface.onInbound(inbound);
    try {
      const response = await surface.handleWebhook(
        "teams",
        new Request("https://example.test/api/v1/messaging/webhook/teams", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "message",
            id: "message-1",
            text: "link-code",
            channelId: "msteams",
            serviceUrl: "https://smba.trafficmanager.net/teams/",
            from: { id: "sender-1" },
            recipient: { id: `28:${credentials.teamsAppId}` },
            conversation: { id: "a:conversation-1", conversationType: "personal" },
          }),
        }),
      );
      expect(response?.status).toBe(401);
      expect(inbound).not.toHaveBeenCalled();
    } finally {
      await surface.shutdown();
    }
  });

  const channel = "19:channel@thread.tacv2";
  const bot = { id: `28:${credentials.teamsAppId}`, name: "Rakazo" };
  const mention = [{ type: "mention", text: "<at>Rakazo</at>", mentioned: bot }];
  const activity = (conversation: object, overrides: object = {}) => ({
    type: "message",
    id: "1700000000001",
    text: "<at>Rakazo</at> hello",
    entities: mention,
    channelId: "msteams",
    serviceUrl: "https://smba.trafficmanager.net/teams/",
    from: { id: "29:sender", name: "Test Sender" },
    recipient: bot,
    conversation,
    ...overrides,
  });
  const post = (root: string, overrides: object = {}) =>
    activity(
      { id: `${channel};messageid=${root}`, conversationType: "channel" },
      { channelData: { team: { id: "19:team" }, channel: { id: channel } }, ...overrides },
    );
  const groupChat = (overrides: object = {}) =>
    activity({ id: "19:chat@thread.v2", conversationType: "groupChat" }, overrides);

  /** The mounted platform, given activities as the Teams SDK hands them over once verified. */
  async function mounted() {
    const initialize = vi.spyOn(TeamsAdapter.prototype, "initialize");
    const surface = new ChatSdkMessagingSurface(messagingPlatformsFromEnv(credentials));
    const events: MessagingInboundMessage[] = [];
    surface.onInbound(async (event) => {
      if (event.type === "message") events.push(event);
    });
    await surface.initialize();
    const adapter = initialize.mock.contexts[0] as unknown as {
      app: { apiFor: unknown; sendTo: unknown };
      bridgeAdapter: { getWebhookOptions: () => unknown };
      handleMessageActivity(ctx: unknown): Promise<void>;
    };
    initialize.mockRestore();
    const rooms = {
      teams: {
        getById: vi.fn(async () => ({ name: "Marketing" })),
        getConversations: vi.fn(async () => [{ id: channel }]),
      },
      conversations: { getMembers: vi.fn(async () => [{ name: "Ada" }, { name: "Ben" }]) },
    };
    adapter.app.apiFor = () => rooms;
    const sendTo = vi.fn(async (_target: { conversationId: string }, _activity: unknown) => ({
      id: "sent-1",
    }));
    adapter.app.sendTo = sendTo;
    const receive = async (received: object) => {
      const pending: Promise<unknown>[] = [];
      adapter.bridgeAdapter.getWebhookOptions = () => ({
        waitUntil: (task: Promise<unknown>) => pending.push(task),
      });
      await adapter.handleMessageActivity({ activity: received });
      await Promise.all(pending);
    };
    return { surface, events, rooms, sendTo, receive };
  }

  it("answers a channel mention in its own thread and a group chat in the chat", async () => {
    const { surface, events, sendTo, receive } = await mounted();
    try {
      await receive(post("1700000000001"));
      await receive(post("1700000000001", { id: "1700000000002" }));
      await receive(post("1700000000003", { id: "1700000000003" }));
      await receive(groupChat({ id: "1700000000004" }));
      expect(events.map(({ kind, conversationKey }) => [kind, conversationKey])).toEqual([
        ["mention", channel],
        ["mention", channel],
        ["mention", channel],
        ["mention", "19:chat@thread.v2"],
      ]);
      expect(new Set(events.map(({ workspaceId }) => workspaceId))).toEqual(
        new Set([credentials.teamsAppTenantId]),
      );
      // The room keeps only its newest thread, so each answer relies on its message's own.
      const newest = events[2]!.threadId;
      const send = (event: MessagingInboundMessage, room: string) =>
        surface.sendToThread(
          { threadId: resolveMessagingThreadId(room, event.replyThreadId ?? null), body: "Hi" },
          {
            operationId: "op",
            traceId: "op",
            spaceId: "",
            userId: "",
            signal: new AbortController().signal,
          },
        );
      await send(events[1]!, newest);
      await send(events[3]!, events[3]!.threadId);
      expect(sendTo.mock.calls.map(([target]) => target.conversationId)).toEqual([
        `${channel};messageid=1700000000001`,
        "19:chat@thread.v2",
      ]);
    } finally {
      await surface.shutdown();
    }
  });

  it("drops its own posts and repeats, and only overhears other bots and unaddressed posts", async () => {
    const { surface, events, receive } = await mounted();
    try {
      await receive(post("1700000000001", { from: bot }));
      expect(events).toEqual([]);
      await receive(post("1700000000002", { id: "1700000000002" }));
      await receive(post("1700000000002", { id: "1700000000002" }));
      await receive(
        post("1700000000003", { id: "1700000000003", from: { id: "28:other", name: "Other" } }),
      );
      // Naming the bot in text is not a mention.
      await receive(
        post("1700000000004", { id: "1700000000004", text: "@Rakazo hello", entities: [] }),
      );
      expect(events.map(({ handle, kind, senderIsBot }) => [handle, kind, senderIsBot])).toEqual([
        ["1700000000002", "mention", false],
        ["1700000000003", "ambient", true],
        ["1700000000004", "ambient", false],
      ]);
    } finally {
      await surface.shutdown();
    }
  });

  it("names rooms once and still delivers when Teams cannot name one", async () => {
    const { surface, events, rooms, receive } = await mounted();
    try {
      rooms.teams.getById.mockRejectedValueOnce(new Error("not installed in the team"));
      await receive(post("1700000000001"));
      await receive(post("1700000000002", { id: "1700000000002" }));
      await receive(post("1700000000003", { id: "1700000000003" }));
      await receive(groupChat({ id: "1700000000004" }));
      await receive(
        groupChat({
          id: "1700000000005",
          conversation: { id: "19:b@thread.v2", conversationType: "groupChat", name: "Launch" },
        }),
      );
      expect(events.map(({ channelName }) => channelName)).toEqual([
        null,
        "Marketing / General",
        "Marketing / General",
        "Ada, Ben",
        "Launch",
      ]);
      expect(rooms.teams.getById).toHaveBeenCalledTimes(2);
      expect(rooms.conversations.getMembers).toHaveBeenCalledTimes(1);
    } finally {
      await surface.shutdown();
    }
  });

  it("uses durable thread ids that preserve the service URL and conversation type", () => {
    const adapter = new TeamsAdapter({
      appId: credentials.teamsAppId,
      appPassword: credentials.teamsAppPassword,
      appTenantId: credentials.teamsAppTenantId,
      appType: "SingleTenant",
    });
    const direct = {
      conversationId: "a:conversation-1",
      serviceUrl: "https://smba.trafficmanager.net/teams/",
      conversationType: "personal" as const,
    };
    const id = adapter.encodeThreadId(direct);
    expect(adapter.decodeThreadId(id)).toMatchObject({
      conversationId: direct.conversationId,
      serviceUrl: direct.serviceUrl,
    });
    expect(adapter.isDM(id)).toBe(true);
    expect(adapter.isDM(adapter.encodeThreadId({ ...direct, conversationType: "groupChat" }))).toBe(
      false,
    );
  });
});
