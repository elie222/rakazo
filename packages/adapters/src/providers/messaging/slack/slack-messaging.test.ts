import { createHmac } from "node:crypto";
import type * as SlackAdapterModule from "@chat-adapter/slack";
import type { AdapterContext, MessagingInboundMessage } from "@rakazo/adapter-kit";
import { expectLinearTime } from "@rakazo/contracts/test-timing";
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
  /** Whether a post that carries a bot's name is refused for lack of its scope. */
  refuseName: false,
  /** A method's answer for one test, in place of its usual one. */
  results: {} as Record<string, Record<string, unknown>>,
}));

const slackResults: Record<string, () => Record<string, unknown>> = {
  "auth.test": () => ({ ok: true, user_id: "UBOT", bot_id: "BBOT" }),
  "users.info": () => ({ ok: true, user: { name: "test-user", real_name: "Test User" } }),
  "reactions.add": () => slack.reactionResult,
  "reactions.remove": () => slack.results["reactions.remove"] ?? { ok: true },
  "conversations.info": () => ({ ok: true, channel: { id: "CTEST", name: "general" } }),
  "chat.postMessage": () => ({ ok: true, ts: "1700000000.000002", channel: "CTEST" }),
  "chat.getPermalink": () => ({
    ok: true,
    permalink: "https://test.slack.com/archives/CTEST/p1700000000000002",
  }),
  "chat.delete": () => ({ ok: true }),
};

function slackResponse(method: string, params: Record<string, string>): SlackResponse {
  if (slack.refuseName && params.username)
    return { status: 200, headers: {}, data: { ok: false, error: "missing_scope" } };
  if (method === "chat.postMessage" && slack.postMessageResponse) return slack.postMessageResponse;
  return {
    status: 200,
    headers: {},
    data: slack.results[method] ??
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
            const params = Object.fromEntries(new URLSearchParams(String(request.data ?? "")));
            slack.requests.push({ method, params });
            return {
              ...slackResponse(method, params),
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
  return eventWebhook(
    {
      type: "message",
      channel_type: "channel",
      channel: "CTEST",
      user: "USENDER",
      text,
      ts: "1700000000.000001",
    },
    retryNum,
  );
}

function eventWebhook(event: { ts: string } & Record<string, unknown>, retryNum?: number): Request {
  const body = JSON.stringify({
    type: "event_callback",
    team_id: "TTEST",
    event_id: `Ev${event.ts}`,
    authorizations: [{ user_id: "UBOT", is_bot: true }],
    event,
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
    slack.results = {};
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

  it("swaps eyes for white_check_mark when the answer is done", async () => {
    const { surface, event } = await receiveChannelMention();
    try {
      await surface.acknowledge(event.threadId, event.handle, context);
      await surface.completeReceipt?.(event.threadId, event.handle, context);

      expect(
        slack.requests
          .filter((request) => request.method.startsWith("reactions."))
          .map((request) => [request.method, request.params.name]),
      ).toEqual([
        ["reactions.add", "eyes"],
        ["reactions.remove", "eyes"],
        ["reactions.add", "white_check_mark"],
      ]);
    } finally {
      await surface.shutdown();
    }
  });

  it("still marks done when the eyes were already gone or the check is already there", async () => {
    const { surface, event } = await receiveChannelMention();
    slack.results["reactions.remove"] = { ok: false, error: "no_reaction" };
    slack.reactionResult = { ok: false, error: "already_reacted" };
    try {
      await expect(
        surface.completeReceipt?.(event.threadId, event.handle, context),
      ).resolves.toBeUndefined();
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

  it("keeps Slack's private file address out of an attached file's message", async () => {
    const surface = createSlackSurface();
    const events: MessagingInboundMessage[] = [];
    surface.onInbound(async (event) => {
      if (event.type === "message") events.push(event);
    });
    const outside = "https://docs.example.test/plan";
    for (const [index, url_private] of [
      "https://files.slack.com/files-pri/TTEST-F1/report.pdf",
      outside,
    ].entries()) {
      await surface.handleWebhook(
        "slack",
        eventWebhook({
          type: "message",
          subtype: "file_share",
          channel_type: "im",
          channel: "DTEST",
          user: "USENDER",
          text: "see this",
          ts: `1700000000.00001${index}`,
          files: [{ id: `F${index}`, name: "report.pdf", url_private }],
        }),
      );
    }

    expect(events.map(({ content, mediaUrl }) => ({ content, mediaUrl }))).toEqual([
      { content: "see this", mediaUrl: null },
      { content: "see this", mediaUrl: outside },
    ]);
    expect(events.map((event) => event.attachments?.length)).toEqual([1, 1]);
    await surface.shutdown();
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

  const upload = {
    threadId: "slack:CTEST:1700.1",
    body: "",
    attachment: { name: "report.csv", mimeType: "text/csv", data: Buffer.from("a,b") },
  };

  it("shares the uploaded file in the original thread without a second text post", () =>
    withSurface(async (surface) => {
      slack.results["files.getUploadURLExternal"] = {
        ok: true,
        upload_url: "https://upload.example.test/file",
        file_id: "FTEST",
      };
      slack.results["https://upload.example.test/file"] = { ok: true };
      slack.results["files.completeUploadExternal"] = { ok: true, files: [{ id: "FTEST" }] };
      await surface.sendToThread(upload, context);
      expect(requests("files.completeUploadExternal").map((r) => r.params)).toEqual([
        expect.objectContaining({ channel_id: "CTEST", thread_ts: "1700.1" }),
      ]);
      expect(requests("chat.postMessage")).toEqual([]);
    }));

  it("stops retrying an upload without files:write", () =>
    withSurface(async (surface) => {
      slack.results["files.getUploadURLExternal"] = {
        ok: false,
        error: "missing_scope",
        needed: "files:write",
      };
      await expect(surface.sendToThread(upload, context)).rejects.toMatchObject({
        name: "MessagingSendError",
        permanent: true,
      });
      expect(requests("files.getUploadURLExternal")).toHaveLength(1);
      expect(requests("chat.postMessage")).toEqual([]);
    }));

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

  const reply = {
    threadId: "slack:CTEST:1700000000.000001",
    body: "hi",
    botName: "Renewals Bot",
  };

  it("posts under the bot's name, in the thread and in a broadcast", () =>
    withSurface(async (surface) => {
      await surface.sendToThread(reply, context);
      await surface.sendToThread({ ...reply, broadcastToChannel: true }, context);
      expect(requests("chat.postMessage").map((request) => request.params)).toEqual([
        expect.objectContaining({ username: "Renewals Bot" }),
        expect.objectContaining({ username: "Renewals Bot", reply_broadcast: "true" }),
      ]);
    }));

  it("posts without the name where its scope is missing, trying it again an hour later", () =>
    withSurface(async (surface) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        slack.refuseName = true;
        const sent = { handle: "1700000000.000002" };
        await expect(surface.sendToThread(reply, context)).resolves.toEqual(sent);
        await expect(surface.sendToThread(reply, context)).resolves.toEqual(sent);
        slack.refuseName = false;
        vi.setSystemTime(Date.now() + 60 * 60_000);
        await surface.sendToThread(reply, context);
        expect(requests("chat.postMessage").map((request) => request.params.username)).toEqual([
          "Renewals Bot",
          undefined,
          undefined,
          "Renewals Bot",
        ]);
      } finally {
        slack.refuseName = false;
        vi.useRealTimers();
      }
    }));

  it("knows its own post under a bot's name, live and in a thread's history", () =>
    withSurface(async (surface) => {
      // Slack returns such a post with the app's bot id and the name, but no user.
      const post = (ts: string, botId: string) => ({
        type: "message",
        subtype: "bot_message",
        channel_type: "channel",
        channel: "CTEST",
        thread_ts: "1700000000.000001",
        ts,
        bot_id: botId,
        username: "Renewals Bot",
        text: "<@UBOT> done",
      });
      const own = post("1700000000.000002", "BBOT");
      const other = post("1700000000.000003", "BOTHER");
      const handles: string[] = [];
      surface.onInbound(async (event) => {
        if (event.type === "message") handles.push(event.handle);
      });
      await surface.handleWebhook("slack", eventWebhook(own));
      await surface.handleWebhook("slack", eventWebhook(other));
      expect(handles).toEqual([other.ts]);

      slack.results["conversations.replies"] = {
        ok: true,
        messages: [own, other, post("1700000000.000004", "BBOT")],
      };
      const history = await surface.fetchThreadHistory(
        reply.threadId,
        { before: "1700000000.000004", limit: 10 },
        context,
      );
      expect(history.map((message) => message.handle)).toEqual([other.ts]);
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
