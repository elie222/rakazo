import { createHmac } from "node:crypto";
import type * as SlackAdapterModule from "@chat-adapter/slack";
import type {
  AdapterContext,
  MessagingInboundAction,
  MessagingInboundMessage,
} from "@rakazo/adapter-kit";
import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { deferred } from "@rakazo/core/test-async";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSdkMessagingSurface } from "../../../messaging/chat-sdk-surface.js";
import { messagingPlatformsFromEnv } from "../../../messaging/messaging-platforms.js";
import { slackChannelNames } from "./slack-messaging.js";

type SlackRequest = { method: string; params: Record<string, string> };

type SlackResponse = { status: number; headers: Record<string, string>; data: unknown };

const slack = vi.hoisted(() => ({
  requests: [] as SlackRequest[],
  reactionResult: { ok: true } as Record<string, unknown>,
  postMessageResponse: null as SlackResponse | null,
  /** A method's answer for one test, in place of its usual one. */
  results: {} as Record<string, Record<string, unknown>>,
  /** A method's next answers for one test, each used once before `results`. */
  queued: {} as Record<string, Record<string, unknown>[]>,
}));

const slackResults: Record<string, () => Record<string, unknown>> = {
  "auth.test": () => ({ ok: true, user_id: "UBOT", bot_id: "BBOT" }),
  "users.info": () => ({ ok: true, user: { name: "test-user", real_name: "Test User" } }),
  "reactions.add": () => slack.reactionResult,
  "conversations.info": () => ({ ok: true, channel: { id: "CTEST", name: "general" } }),
  "chat.postMessage": () => ({ ok: true, ts: "1700000000.000002", channel: "CTEST" }),
  "chat.getPermalink": () => ({
    ok: true,
    permalink: "https://test.slack.com/archives/CTEST/p1700000000000002",
  }),
  "chat.delete": () => ({ ok: true }),
  "chat.update": () => ({ ok: true, ts: "1700000000.000002", channel: "CTEST" }),
  "chat.postEphemeral": () => ({ ok: true, message_ts: "1700000000.000003" }),
};

function slackResponse(method: string): SlackResponse {
  if (method === "chat.postMessage" && slack.postMessageResponse) return slack.postMessageResponse;
  return {
    status: 200,
    headers: {},
    data: slack.queued[method]?.shift() ??
      slack.results[method] ??
      slackResults[method]?.() ?? { ok: false, error: "unknown_method" },
  };
}

vi.mock("@chat-adapter/slack", async (importOriginal) => {
  const actual = await importOriginal<typeof SlackAdapterModule>();
  return {
    ...actual,
    createSlackAdapter: (config: Parameters<typeof actual.createSlackAdapter>[0]) =>
      actual.createSlackAdapter({
        ...config,
        // Keep the production client options (retries, rate limits, timeout).
        webClientOptions: {
          ...config?.webClientOptions,
          adapter: async (request) => {
            const method = (request.url ?? "").replace("https://slack.com/api/", "");
            slack.requests.push({
              method,
              params: Object.fromEntries(new URLSearchParams(String(request.data ?? ""))),
            });
            return {
              ...slackResponse(method),
              statusText: "",
              config: request,
              request: { path: `/api/${method}` },
            };
          },
        },
      }),
  };
});

const context: AdapterContext = {
  operationId: "op-test",
  traceId: "trace-test",
  spaceId: "space-test",
  userId: "user-test",
  signal: new AbortController().signal,
};
const signingSecret = "test-slack-signing-secret";

function createSlackSurface() {
  return new ChatSdkMessagingSurface(
    messagingPlatformsFromEnv({ slackBotToken: "xoxb-fake", slackSigningSecret: signingSecret }),
  );
}

function mentionWebhook(retryNum?: number, text = "<@UBOT> ship it?"): Request {
  const body = JSON.stringify({
    type: "event_callback",
    team_id: "TTEST",
    event_id: "EvTEST",
    authorizations: [{ user_id: "UBOT", is_bot: true }],
    event: {
      type: "message",
      channel_type: "channel",
      channel: "CTEST",
      user: "USENDER",
      text,
      ts: "1700000000.000001",
    },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");
  return new Request("https://rakazo.test/api/v1/messaging/webhook/slack", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${signature}`,
      ...(retryNum
        ? { "x-slack-retry-num": String(retryNum), "x-slack-retry-reason": "http_error" }
        : {}),
    },
    body,
  });
}

async function receiveChannelMention() {
  const surface = createSlackSurface();
  const events: MessagingInboundMessage[] = [];
  surface.onInbound(async (event) => {
    if (event.type === "message") events.push(event);
  });
  const response = await surface.handleWebhook("slack", mentionWebhook());
  expect(response?.status).toBe(200);
  expect(events).toHaveLength(1);
  return { surface, event: events[0]! };
}

function reactionRequests() {
  return slack.requests.filter((request) => request.method === "reactions.add");
}

describe("Slack receipt", () => {
  beforeEach(() => {
    slack.requests.length = 0;
    slack.reactionResult = { ok: true };
  });

  it("reacts with eyes on the mention", async () => {
    const { surface, event } = await receiveChannelMention();
    try {
      await surface.acknowledge(event.threadId, event.handle, context);

      expect(event.threadId).toBe("slack:CTEST:1700000000.000001");
      expect(reactionRequests().map((request) => request.params)).toEqual([
        { token: "xoxb-fake", channel: "CTEST", timestamp: "1700000000.000001", name: "eyes" },
      ]);
    } finally {
      await surface.shutdown();
    }
  });

  it("treats a reaction Slack already has as delivered", async () => {
    const { surface, event } = await receiveChannelMention();
    slack.reactionResult = { ok: false, error: "already_reacted" };
    try {
      await expect(
        surface.acknowledge(event.threadId, event.handle, context),
      ).resolves.toBeUndefined();
      expect(reactionRequests()).toHaveLength(1);
    } finally {
      await surface.shutdown();
    }
  });

  it("surfaces any other Slack error", async () => {
    const { surface, event } = await receiveChannelMention();
    slack.reactionResult = { ok: false, error: "missing_scope" };
    try {
      await expect(surface.acknowledge(event.threadId, event.handle, context)).rejects.toThrow(
        "An API error occurred: missing_scope",
      );
    } finally {
      await surface.shutdown();
    }
  });
});

describe("Slack channel names", () => {
  beforeEach(() => {
    slack.requests.length = 0;
  });

  it("names a channel message with its Slack channel", async () => {
    const { surface, event } = await receiveChannelMention();
    try {
      expect(event.channelName).toBe("#general");
      expect(
        slack.requests.find((request) => request.method === "conversations.info")?.params,
      ).toMatchObject({ channel: "CTEST" });
    } finally {
      await surface.shutdown();
    }
  });

  it("asks Slack once per channel until the name expires, and again after a failure", async () => {
    let clock = 0;
    const answers: Array<() => Promise<{ name?: string; isDM?: boolean }>> = [
      () => Promise.reject(new Error("ratelimited")),
      async () => ({ name: "#general" }),
      async () => ({ name: "#renamed" }),
    ];
    const fetchChannelInfo = vi.fn((id: string) =>
      answers.shift()!().then((info) => ({ id, metadata: {}, ...info })),
    );
    const names = slackChannelNames(
      {
        channelIdFromThreadId: (threadId) => threadId.split(":").slice(0, 2).join(":"),
        fetchChannelInfo,
      },
      () => clock,
    );

    await expect(names("slack:CTEST:1.1")).rejects.toThrow("ratelimited");
    await expect(names("slack:CTEST:1.2")).resolves.toBe("#general");
    await expect(names("slack:CTEST:2.1")).resolves.toBe("#general");
    clock += 60 * 60_000;
    await expect(names("slack:CTEST:3.1")).resolves.toBe("#renamed");
    expect(fetchChannelInfo).toHaveBeenCalledTimes(3);
  });

  it("leaves a group DM unnamed", async () => {
    const names = slackChannelNames({
      channelIdFromThreadId: () => "slack:GMPIM",
      fetchChannelInfo: async (id) => ({ id, metadata: {}, name: "#mpdm-a--b-1", isDM: true }),
    });
    await expect(names("slack:GMPIM:1.1")).resolves.toBeNull();
  });
});

describe("Slack inbound retries", () => {
  beforeEach(() => {
    slack.requests.length = 0;
  });

  it("processes Slack's retry of an event the sink failed on, exactly once", async () => {
    const surface = createSlackSurface();
    const processed: string[] = [];
    let failNext = true;
    surface.onInbound(async (event) => {
      if (failNext) {
        failNext = false;
        throw new Error("provision failed");
      }
      if (event.type === "message") processed.push(event.handle);
    });
    try {
      // Slack marks the event delivered and Chat marks the message seen
      // before the sink runs; both must be cleared or the retry is dropped.
      expect((await surface.handleWebhook("slack", mentionWebhook()))?.status).toBe(500);
      expect((await surface.handleWebhook("slack", mentionWebhook(1)))?.status).toBe(200);
      expect((await surface.handleWebhook("slack", mentionWebhook(2)))?.status).toBe(200);

      expect(processed).toEqual(["1700000000.000001"]);
    } finally {
      await surface.shutdown();
    }
  });
});

describe("Slack inbound formatting", () => {
  it.each([
    ["unmatched emphasis", "*_".repeat(8_000)],
    ["deeply nested quotes", ">".repeat(7_000)],
  ])("delivers a message full of %s promptly and in full", async (_name, hostile) => {
    const surface = createSlackSurface();
    const events: MessagingInboundMessage[] = [];
    surface.onInbound(async (event) => {
      if (event.type === "message") events.push(event);
    });
    let response = null as Response | null;
    await expectLinearTime(async () => {
      response = await surface.handleWebhook("slack", mentionWebhook(undefined, hostile));
    });
    expect(response?.status).toBe(200);
    expect(events[0]?.content).toBe(hostile);
  });

  it("still renders link targets in an ordinary message", async () => {
    const surface = createSlackSurface();
    const events: MessagingInboundMessage[] = [];
    surface.onInbound(async (event) => {
      if (event.type === "message") events.push(event);
    });
    const text = "<@UBOT> *read* <https://example.test/spec|the spec> first";
    await surface.handleWebhook("slack", mentionWebhook(undefined, text));
    expect(events[0]?.content).toBe("@Test User read the spec (https://example.test/spec) first");
  });
});

describe("Slack sends", () => {
  beforeEach(() => {
    slack.requests.length = 0;
    slack.postMessageResponse = null;
  });

  function postRequests() {
    return slack.requests.filter((request) => request.method === "chat.postMessage");
  }

  it.each([
    [
      "a rate limit, with Slack's retry-after",
      { status: 429, headers: { "retry-after": "30" }, data: { ok: false, error: "ratelimited" } },
      { permanent: false, retryAfterMs: 30_000 },
    ],
    [
      "a server error",
      { status: 503, headers: {}, data: "" },
      { permanent: false, retryAfterMs: null },
    ],
    [
      "a channel the bot cannot reach",
      { status: 200, headers: {}, data: { ok: false, error: "channel_not_found" } },
      { permanent: true, retryAfterMs: null },
    ],
    [
      "a revoked token",
      { status: 200, headers: {}, data: { ok: false, error: "invalid_auth" } },
      { permanent: true, retryAfterMs: null },
    ],
  ] as const)(
    "fails fast on %s and leaves retries to the outbox",
    async (_label, response, classified) => {
      const surface = createSlackSurface();
      slack.postMessageResponse = response;
      try {
        await expect(
          surface.sendToThread({ threadId: "slack:CTEST:", body: "hi" }, context),
        ).rejects.toMatchObject({ name: "MessagingSendError", ...classified });
        expect(postRequests()).toHaveLength(1);
      } finally {
        await surface.shutdown();
      }
    },
  );

  it("returns the posted message handle", async () => {
    const surface = createSlackSurface();
    try {
      await expect(
        surface.sendToThread({ threadId: "slack:CTEST:", body: "hi" }, context),
      ).resolves.toEqual({ handle: "1700000000.000002" });
      expect(postRequests()).toHaveLength(1);
    } finally {
      await surface.shutdown();
    }
  });
});

describe("Slack thread broadcasts, links and deletes", () => {
  beforeEach(() => {
    slack.requests.length = 0;
    slack.postMessageResponse = null;
    slack.results = {};
  });

  async function withSurface(work: (surface: ChatSdkMessagingSurface) => Promise<void>) {
    const surface = createSlackSurface();
    try {
      await work(surface);
    } finally {
      await surface.shutdown();
    }
  }

  const requests = (method: string) => slack.requests.filter((r) => r.method === method);

  it("posts a broadcast reply into its thread and the channel", () =>
    withSurface(async (surface) => {
      await expect(
        surface.sendToThread(
          {
            threadId: "slack:CTEST:1700000000.000001",
            body: "**Shipped**",
            broadcastToChannel: true,
          },
          context,
        ),
      ).resolves.toEqual({ handle: "1700000000.000002" });
      expect(requests("chat.postMessage")).toEqual([
        {
          method: "chat.postMessage",
          params: expect.objectContaining({
            channel: "CTEST",
            thread_ts: "1700000000.000001",
            reply_broadcast: "true",
            markdown_text: "**Shipped**",
          }),
        },
      ]);
    }));

  it("resolves mentions and emoji in a broadcast as in any reply, and shares only that post", () =>
    withSurface(async (surface) => {
      // A message from alice teaches the adapter her user id.
      slack.results["users.info"] = { ok: true, user: { name: "alice", real_name: "alice" } };
      surface.onInbound(async () => undefined);
      await surface.handleWebhook("slack", mentionWebhook());
      slack.requests.length = 0;

      await Promise.all([
        surface.sendToThread(
          {
            threadId: "slack:CTEST:1700000000.000001",
            body: "@alice shipped {{emoji:rocket}}",
            broadcastToChannel: true,
          },
          context,
        ),
        surface.sendToThread(
          { threadId: "slack:CTEST:1700000000.000001", body: "In the thread only" },
          context,
        ),
      ]);
      const posts = requests("chat.postMessage").map((request) => request.params);
      expect(posts).toHaveLength(2);
      expect(posts.find((post) => post.markdown_text?.includes("shipped"))).toMatchObject({
        reply_broadcast: "true",
        markdown_text: "<@USENDER> shipped :rocket:",
      });
      expect(posts.find((post) => post.markdown_text === "In the thread only")).not.toHaveProperty(
        "reply_broadcast",
      );
    }));

  it.each([
    ["a message outside a thread", { threadId: "slack:CTEST:" }],
    [
      "a file",
      {
        threadId: "slack:CTEST:1700000000.000001",
        attachment: { name: "a.txt", mimeType: "text/plain", data: new Uint8Array([1]) },
      },
    ],
  ])("refuses to broadcast %s for good, sending nothing", (_label, request) =>
    withSurface(async (surface) => {
      await expect(
        surface.sendToThread({ ...request, body: "hi", broadcastToChannel: true }, context),
      ).rejects.toMatchObject({ name: "MessagingSendError", permanent: true });
      expect(requests("chat.postMessage")).toEqual([]);
    }),
  );

  it("links a message by its channel and timestamp", () =>
    withSurface(async (surface) => {
      await expect(
        surface.getMessageLink("slack:CTEST:1700000000.000001", "1700000000.000002", context),
      ).resolves.toBe("https://test.slack.com/archives/CTEST/p1700000000000002");
      expect(requests("chat.getPermalink")).toEqual([
        {
          method: "chat.getPermalink",
          params: expect.objectContaining({ channel: "CTEST", message_ts: "1700000000.000002" }),
        },
      ]);
    }));

  it.each([
    ["a message Slack cannot find", { ok: false, error: "message_not_found" }, "1700000000.000002"],
    [
      "a link that is not https",
      { ok: true, permalink: "javascript:alert(1)" },
      "1700000000.000002",
    ],
    ["a handle that is not a timestamp", undefined, "ephemeral:1700000000.000002:e30="],
  ])("has no link for %s", (_label, result, handle) =>
    withSurface(async (surface) => {
      if (result) slack.results["chat.getPermalink"] = result;
      await expect(surface.getMessageLink("slack:CTEST:", handle, context)).resolves.toBeNull();
    }),
  );

  it("deletes a message by its channel and timestamp, and one already gone counts as deleted", () =>
    withSurface(async (surface) => {
      await expect(
        surface.deleteMessage("slack:CTEST:1700000000.000001", "1700000000.000002", context),
      ).resolves.toBe(true);
      slack.results["chat.delete"] = { ok: false, error: "message_not_found" };
      await expect(
        surface.deleteMessage("slack:CTEST:", "1700000000.000002", context),
      ).resolves.toBe(true);
      expect(requests("chat.delete").map((request) => request.params)).toEqual([
        expect.objectContaining({ channel: "CTEST", ts: "1700000000.000002" }),
        expect.objectContaining({ channel: "CTEST", ts: "1700000000.000002" }),
      ]);
    }));

  it("refuses for good a message the bot may not delete", () =>
    withSurface(async (surface) => {
      slack.results["chat.delete"] = { ok: false, error: "cant_delete_message" };
      await expect(
        surface.deleteMessage("slack:CTEST:", "1700000000.000002", context),
      ).rejects.toMatchObject({ name: "MessagingSendError", permanent: true });
    }));

  it("refuses an ephemeral handle before any request, so its URL is never called", () =>
    withSurface(async (surface) => {
      const fetched = vi.spyOn(globalThis, "fetch");
      const forged = `ephemeral:1700000000.000002:${btoa(JSON.stringify({ responseUrl: "https://hooks.slack.com/actions/x", userId: "U1" }))}`;
      await expect(surface.deleteMessage("slack:CTEST:", forged, context)).rejects.toMatchObject({
        name: "MessagingSendError",
        permanent: true,
      });
      expect(slack.requests.filter((r) => r.method !== "auth.test")).toEqual([]);
      expect(fetched).not.toHaveBeenCalled();
      fetched.mockRestore();
    }));
});

/** A signed button click, form-encoded as Slack posts it to the Interactivity URL. */
function buttonClickWebhook(): Request {
  const body = new URLSearchParams({
    payload: JSON.stringify({
      type: "block_actions",
      team: { id: "TTEST" },
      user: { id: "UOWNER", username: "owner", name: "owner" },
      channel: { id: "CTEST" },
      container: { type: "message", channel_id: "CTEST", message_ts: "1700000000.000002" },
      message: { ts: "1700000000.000002", thread_ts: "1700000000.000001" },
      actions: [{ type: "button", action_id: "allow", value: "message-1" }],
      trigger_id: "trigger-1",
    }),
  }).toString();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");
  return new Request("https://rakazo.test/api/v1/messaging/webhook/slack", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${signature}`,
    },
    body,
  });
}

describe("Slack approval buttons", () => {
  beforeEach(() => {
    slack.requests.length = 0;
    slack.postMessageResponse = null;
    slack.results = {};
  });

  function requests(method: string) {
    return slack.requests.filter((request) => request.method === method);
  }

  it("posts buttons under the text, which stays the fallback, with Slack markup shown as text", async () => {
    const surface = createSlackSurface();
    try {
      await surface.sendToThread(
        {
          threadId: "slack:CTEST:1700000000.000001",
          body: "Run this command?\n```\necho <!channel> & <https://example.test|done>\n```",
          buttons: [
            { id: "allow", label: "Allow once", value: "message-1", style: "primary" },
            { id: "deny", label: "Deny", value: "message-1", style: "danger" },
          ],
        },
        context,
      );
      const [post] = requests("chat.postMessage");
      // A command's text shows as written instead of notifying the channel or linking.
      const shown =
        "Run this command?\n```\necho &lt;!channel&gt; &amp; &lt;https://example.test|done&gt;\n```";
      expect(post?.params.text).toBe(shown);
      expect(JSON.parse(post!.params.blocks!)).toEqual([
        { type: "section", text: { type: "mrkdwn", text: shown } },
        {
          type: "actions",
          elements: [
            expect.objectContaining({ action_id: "allow", value: "message-1", style: "primary" }),
            expect.objectContaining({ action_id: "deny", value: "message-1", style: "danger" }),
          ],
        },
      ]);
    } finally {
      await surface.shutdown();
    }
  });

  it("escapes a card's text, and posts one whose buttons are gone without them", async () => {
    const surface = createSlackSurface();
    try {
      await surface.sendToThread(
        {
          threadId: "slack:CTEST:1700000000.000001",
          body: "Clips asks:\n<!channel> see <https://example.com|this> & more",
          buttons: [],
        },
        context,
      );
      const [post] = requests("chat.postMessage");
      const escaped =
        "Clips asks:\n&lt;!channel&gt; see &lt;https://example.com|this&gt; &amp; more";
      expect(post?.params.text).toBe(escaped);
      expect(JSON.parse(post!.params.blocks!)).toEqual([
        { type: "section", text: { type: "mrkdwn", text: escaped } },
      ]);
    } finally {
      await surface.shutdown();
    }
  });

  it("answers a click at once and hands it on as an action from the person who clicked", async () => {
    const surface = createSlackSurface();
    const clicks: MessagingInboundAction[] = [];
    const handled = deferred();
    surface.onInbound(async (event) => {
      if (event.type !== "action") return;
      clicks.push(event);
      await handled.promise;
    });
    try {
      // Slack shows the click as failed unless it is answered within three seconds.
      expect((await surface.handleWebhook("slack", buttonClickWebhook()))?.status).toBe(200);
      await vi.waitFor(() => expect(clicks).toHaveLength(1));
      expect(clicks[0]).toEqual({
        type: "action",
        provider: "slack",
        threadId: "slack:CTEST:1700000000.000001",
        handle: "1700000000.000002",
        from: "UOWNER",
        actionId: "allow",
        value: "message-1",
      });
    } finally {
      handled.resolve();
      await surface.shutdown();
    }
  });

  it("replaces the clicked message without its buttons, or tells only the person who clicked", async () => {
    const surface = createSlackSurface();
    const action: MessagingInboundAction = {
      type: "action",
      provider: "slack",
      threadId: "slack:CTEST:1700000000.000001",
      handle: "1700000000.000002",
      from: "UOTHER",
      actionId: "allow",
      value: "message-1",
    };
    try {
      await surface.answerAction(action, { body: "Answered: Allow once", replace: true }, context);
      await surface.answerAction(action, { body: "Only the owner", replace: false }, context);

      const [update] = requests("chat.update");
      expect(update?.params).toMatchObject({ channel: "CTEST", ts: "1700000000.000002" });
      expect(JSON.parse(update!.params.blocks!)).toEqual([
        expect.objectContaining({ type: "section" }),
      ]);
      const [ephemeral] = requests("chat.postEphemeral");
      expect(ephemeral?.params).toMatchObject({
        channel: "CTEST",
        user: "UOTHER",
        thread_ts: "1700000000.000001",
      });
    } finally {
      await surface.shutdown();
    }
  });
});

describe("Slack request files", () => {
  const thread = "slack:CTEST:1700000000.000001";
  const shared = "1700000000.000005";
  const take = { name: "take.mp4", mimeType: "video/mp4", data: new Uint8Array([1, 2, 3]) };
  const plan = { name: "plan.pdf", mimeType: "application/pdf", data: new Uint8Array([4, 5]) };
  const buttons = [
    { id: "allow", label: "Allow once", value: "message-1", style: "primary" as const },
    { id: "deny", label: "Deny", value: "message-1", style: "danger" as const },
  ];

  beforeEach(() => {
    slack.requests.length = 0;
    slack.postMessageResponse = null;
    slack.queued = {};
    slack.results = {
      "files.getUploadURLExternal": {
        ok: true,
        upload_url: "https://files.slack.test/upload",
        file_id: "F1",
      },
      "https://files.slack.test/upload": { ok: true },
      "files.completeUploadExternal": { ok: true, files: [{ id: "F1" }, { id: "F2" }] },
      "files.info": {
        ok: true,
        file: {
          id: "F1",
          shares: { public: { CTEST: [{ ts: shared, thread_ts: "1700000000.000001" }] } },
        },
      },
    };
  });

  const requests = (method: string) => slack.requests.filter((r) => r.method === method);

  async function send() {
    const surface = createSlackSurface();
    try {
      return await surface.sendToThread(
        { threadId: thread, body: "Spend 77 credits?", buttons, files: [take, plan] },
        context,
      );
    } finally {
      await surface.shutdown();
    }
  }

  function sharedMessage(blocks: unknown[]) {
    slack.results["conversations.replies"] = {
      ok: true,
      messages: [{ ts: "1700000000.000001" }, { ts: shared, blocks }],
    };
  }

  it("posts the files in the thread in one message with the request's text and buttons", async () => {
    sharedMessage([{ type: "section" }, { type: "actions" }]);

    await expect(send()).resolves.toEqual({ handle: shared });

    const [complete] = requests("files.completeUploadExternal");
    expect(complete?.params).toMatchObject({ channel_id: "CTEST", thread_ts: "1700000000.000001" });
    expect(JSON.parse(complete!.params.files!)).toHaveLength(2);
    expect(JSON.parse(complete!.params.blocks!)).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "Spend 77 credits?" } },
      {
        type: "actions",
        elements: [
          expect.objectContaining({ action_id: "allow", value: "message-1" }),
          expect.objectContaining({ action_id: "deny", value: "message-1" }),
        ],
      },
    ]);
    expect(requests("chat.postMessage")).toEqual([]);
  });

  it("posts the request under the files when Slack shared them without its buttons", async () => {
    sharedMessage([{ type: "section" }]);

    await expect(send()).resolves.toEqual({ handle: "1700000000.000002" });

    const [post] = requests("chat.postMessage");
    expect(post?.params).toMatchObject({
      thread_ts: "1700000000.000001",
      text: "Spend 77 credits?",
    });
    expect(JSON.parse(post!.params.blocks!)).toContainEqual(
      expect.objectContaining({ type: "actions" }),
    );
  });

  it("shares the files alone and posts the request under them when Slack refuses its blocks", async () => {
    slack.queued["files.completeUploadExternal"] = [{ ok: false, error: "invalid_blocks" }];

    await expect(send()).resolves.toEqual({ handle: "1700000000.000002" });

    const completes = requests("files.completeUploadExternal");
    expect(completes.map((request) => request.params.blocks !== undefined)).toEqual([true, false]);
    expect(requests("chat.postMessage")).toHaveLength(1);
  });
});
