import { AsyncLocalStorage } from "node:async_hooks";
import { replaceBareMentions } from "@chat-adapter/shared";
import type { SlackAdapter } from "@chat-adapter/slack";
import type {
  MessagingCapabilities,
  MessagingInboundMessage,
  MessagingOutbound,
} from "@rakazo/adapter-kit";
import type { Adapter } from "chat";
import { convertEmojiPlaceholders } from "chat";
import type { MessagingPlatform } from "../../../messaging/chat-sdk-surface.js";
import { boundInboundMarkdown } from "../../../messaging/chat-sdk-surface.js";
import { lazyChatAdapter } from "../../../messaging/lazy-chat-adapter.js";
import { splitMarkdown } from "../../../messaging/markdown-split.js";
import {
  asRecord,
  defineMessagingPlatform,
  MESSAGING_SEND_TIMEOUT_MS,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";

/** What Slack supports, for both the deployment's own bot and workspace installs. */
export const SLACK_MESSAGING_CAPABILITIES: MessagingCapabilities = {
  direct: true,
  groups: true,
  receipt: "reaction",
  files: true,
  broadcastReply: true,
  messageLinks: true,
  deleteOwnMessage: true,
  customSenderName: true,
};

/**
 * A Slack message timestamp. Anything else is refused before the adapter sees it: its
 * `ephemeral:` ids would make a delete post to the URL they carry.
 */
const SLACK_MESSAGE_TS_RE = /^\d+\.\d+$/;

/** A request Slack would refuse every time, caught before it is sent. */
class SlackRequestError extends Error {
  override readonly name = "SlackRequestError";
}

type SlackMountEnv = {
  slackBotToken: string;
  slackSigningSecret?: string;
  slackSocketMode?: string;
  slackAppToken?: string;
};

function mountSlackPlatform(
  env: SlackMountEnv,
  context: { pollInboundMessages?: boolean },
): MessagingPlatform {
  const socketMode = env.slackSocketMode === "true" && Boolean(env.slackAppToken);
  // Only the process owning the inbound sink (API) opens a Socket Mode WebSocket;
  // send-only workers use WebClient without opening a duplicate socket connection.
  const listenSocket = socketMode && Boolean(context.pollInboundMessages);
  const config = {
    botToken: env.slackBotToken,
    ...(env.slackSigningSecret ? { signingSecret: env.slackSigningSecret } : {}),
    ...(listenSocket
      ? { mode: "socket" as const, appToken: env.slackAppToken }
      : {
          mode: "webhook" as const,
          ...(!env.slackSigningSecret ? { webhookVerifier: () => false } : {}),
        }),
    // WebClient defaults to ten retries over ~30 minutes with no timeout,
    // sleeping through rate limits; that duplicates posts and stalls the
    // outbox. Fail fast and let the outbox back off (honouring retryAfter).
    webClientOptions: {
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      timeout: MESSAGING_SEND_TIMEOUT_MS,
    },
  };
  let loaded: SlackAdapter | undefined;
  // Set while a post should also show in the channel; the adapter has no option for it.
  const broadcastReply = new AsyncLocalStorage<boolean>();
  // The bot name a post shows; the adapter has no option for it either.
  const postingAs = new AsyncLocalStorage<string>();
  let nameRefusedUntil = 0;
  const adapter = lazyChatAdapter("slack", async () => {
    const { createSlackAdapter } = await import("@chat-adapter/slack");
    const slack = createSlackAdapter(config);
    // The adapter posts through this client, whichever workspace token it resolves.
    const { chat } = (slack as unknown as { _client: Pick<SlackAdapter["client"], "chat"> })
      ._client;
    const postMessage = chat.postMessage.bind(chat);
    chat.postMessage = (async (args: Parameters<typeof postMessage>[0]) => {
      const plain = broadcastReply.getStore()
        ? ({ ...args, reply_broadcast: true } as typeof args)
        : args;
      const username = postingAs.getStore();
      if (!username || Date.now() < nameRefusedUntil) return postMessage(plain);
      return postMessage({ ...plain, username } as typeof args).catch((error: unknown) => {
        // A workspace connected before `chat:write.customize` was requested refuses the name,
        // not the message. Reconnecting may keep the same token, so it is tried again hourly.
        if (slackPlatformError(error) !== "missing_scope") throw error;
        nameRefusedUntil = Date.now() + 60 * 60_000;
        return postMessage(plain);
      });
    }) as typeof chat.postMessage;
    boundInboundMarkdown(slack);
    // Slack's reactions.add fails with already_reacted when a replayed inbound reacts twice.
    const addReaction = slack.addReaction.bind(slack);
    const deleteMessage = slack.deleteMessage.bind(slack);
    Object.assign(slack, {
      addReaction: (threadId, messageId, emoji) =>
        addReaction(threadId, messageId, emoji).catch((error: unknown) => {
          if (slackPlatformError(error) !== "already_reacted") throw error;
        }),
      deleteMessage: async (threadId, messageId) => {
        if (!SLACK_MESSAGE_TS_RE.test(messageId))
          throw new SlackRequestError("Invalid Slack message timestamp");
        // A message already gone is what the delete asked for.
        await deleteMessage(threadId, messageId).catch((error: unknown) => {
          if (slackPlatformError(error) !== "message_not_found") throw error;
        });
      },
      // ChatSdkMessagingSurface calls stopPolling() on stopReceiving()/shutdown().
      stopPolling: () => slack.disconnect(),
    } satisfies Pick<Adapter, "addReaction" | "deleteMessage"> & {
      stopPolling: () => Promise<void>;
    });
    loaded = slack;
    return slack;
  });
  // The surface initializes the adapter before calling these.
  const slackClient = () => {
    if (!loaded) throw new Error("Slack adapter is not initialized");
    return loaded;
  };
  return {
    provider: "slack",
    outbound: slackOutbound,
    capabilities: SLACK_MESSAGING_CAPABILITIES,
    adapter,
    fetchChannelName: slackChannelNames(adapter),
    enrichTeamRoom: enrichSlackTeamRoom,
    redeliveryKeys: slackRedeliveryKeys,
    isPermanentSendError: (error) =>
      error instanceof SlackRequestError ||
      SLACK_PERMANENT_ERRORS.has(slackPlatformError(error) ?? ""),
    postAs: (botName, post) => postingAs.run(botName, post),
    postBroadcast: async (threadId, message) => {
      const slack = slackClient();
      if (!slack.decodeThreadId(threadId).threadTs)
        throw new SlackRequestError("Only a thread reply can be broadcast");
      // The adapter's own post resolves mentions and formats the message as any reply.
      const sent = await broadcastReply.run(true, () => slack.postMessage(threadId, message));
      return { id: typeof sent.id === "string" ? sent.id : "" };
    },
    getMessageLink: async (threadId, handle) => {
      if (!SLACK_MESSAGE_TS_RE.test(handle)) return null;
      const slack = slackClient();
      const { channel } = slack.decodeThreadId(threadId);
      const result = await slack.client.chat
        .getPermalink({ token: env.slackBotToken, channel, message_ts: handle })
        .catch((error: unknown) => {
          if (SLACK_MISSING_MESSAGE_ERRORS.has(slackPlatformError(error) ?? "")) return null;
          throw error;
        });
      return httpsUrl(result?.permalink);
    },
  };
}

export const slackMessaging = defineMessagingPlatform({
  env: {
    slackBotToken: { name: "SLACK_BOT_TOKEN", required: true },
    slackSigningSecret: { name: "SLACK_SIGNING_SECRET", required: true },
    slackSocketMode: { name: "SLACK_SOCKET_MODE" },
    slackAppToken: { name: "SLACK_APP_TOKEN" },
  },
  mount(env, context) {
    return mountSlackPlatform(env, context);
  },
  named(env, context) {
    // Allow Socket Mode with SLACK_BOT_TOKEN + SLACK_APP_TOKEN even without SLACK_SIGNING_SECRET.
    if (
      context.defaultMounted ||
      env.slackSocketMode !== "true" ||
      !env.slackBotToken ||
      !env.slackAppToken
    ) {
      return [];
    }
    return [mountSlackPlatform(env, context)];
  },
});

/** How long a looked-up channel name is reused, so a rename shows within the hour. */
const SLACK_CHANNEL_NAME_TTL_MS = 60 * 60_000;

/**
 * Slack events carry only a channel id, so its name comes from `conversations.info`, once per
 * channel and hour. A lookup still running is shared; a failed one is tried again next message.
 */
export function slackChannelNames(
  adapter: Pick<Adapter, "channelIdFromThreadId" | "fetchChannelInfo">,
  now = Date.now,
): (threadId: string) => Promise<string | null> {
  const names = new Map<string, { name: Promise<string | null>; expiresAt: number }>();
  return (threadId) => {
    const channelId = adapter.channelIdFromThreadId(threadId);
    const cached = names.get(channelId);
    if (cached && cached.expiresAt > now()) return cached.name;
    if (!adapter.fetchChannelInfo) return Promise.resolve(null);
    // A group DM has a generated name, not one anyone chose.
    const name = adapter
      .fetchChannelInfo(channelId)
      .then((info) => (info.isDM ? null : (info.name ?? null)));
    const entry = { name, expiresAt: now() + SLACK_CHANNEL_NAME_TTL_MS };
    names.set(channelId, entry);
    name.catch(() => {
      if (names.get(channelId) === entry) names.delete(channelId);
    });
    return name;
  };
}

/** Slack's `markdown_text` holds at most 12,000 characters; `text` would allow more but shows Markdown as typed. */
export const SLACK_MARKDOWN_LIMIT = 12_000;

/** A Slack user id is at most this long; the adapter rewrites `@name` to `<@name>` or `<@id>`. */
const SLACK_USER_ID_LENGTH = 12;

/** The text the adapter sends for a Markdown part: emoji placeholders resolved and each bare
 * `@name` mention written as long as its `<@id>` form can be, so a part never grows past the limit. */
export function slackPayloads(markdown: string): string[] {
  return [
    replaceBareMentions(
      convertEmojiPlaceholders(markdown, "slack"),
      (_mention, name) => `<@${name.padEnd(SLACK_USER_ID_LENGTH, "U")}>`,
    ),
  ];
}

/** Slack posts a Markdown part as `markdown_text`, split to stay under its own limit. */
export const slackOutbound: MessagingOutbound = {
  markdown: true,
  split: (body) => splitMarkdown(body, { limit: SLACK_MARKDOWN_LIMIT, sent: slackPayloads }),
};

/**
 * Slack errors a retry cannot fix: the bot cannot reach the channel, its token is dead or lacks a
 * scope (such as `files:write` for a reply's file), or the message is not one it may delete.
 */
const SLACK_PERMANENT_ERRORS = new Set([
  "missing_scope",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "invalid_auth",
  "account_inactive",
  "token_revoked",
  "cant_delete_message",
]);

/** Slack's answers for a message it has no link for. */
const SLACK_MISSING_MESSAGE_ERRORS = new Set([
  "message_not_found",
  "channel_not_found",
  "thread_not_found",
]);

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/** Slack's marker for a dispatched event; it turns Slack's retries into no-ops. */
function slackRedeliveryKeys(payload: unknown): string[] {
  const eventId = stringField(asRecord(payload) ?? {}, "event_id");
  return eventId ? [`slack:event-delivered:${eventId}`] : [];
}

/** Pull Slack team-room fields the Chat SDK does not expose on Message. */
export function enrichSlackTeamRoom(
  raw: unknown,
  base: MessagingInboundMessage,
): Partial<MessagingInboundMessage> {
  const root = asRecord(raw);
  if (!root) return {};
  const event = asRecord(root.event) ?? root;
  const teamId =
    stringField(root, "team_id") ?? stringField(event, "team") ?? stringField(event, "team_id");
  const eventType = stringField(event, "type");
  const botProfile = asRecord(event.bot_profile) ?? {};
  const botId = stringField(event, "bot_id") ?? stringField(botProfile, "id");
  const threadTs = stringField(event, "thread_ts");
  const channel = stringField(event, "channel");
  const enrichment: Partial<MessagingInboundMessage> = {};
  // Keep Slack's full revision timestamp. The SDK's Date drops sub-millisecond digits.
  const revision = stringField(asRecord(event.edited) ?? {}, "ts");
  if (base.editId && revision) enrichment.editId = revision;
  if (teamId) enrichment.workspaceId = teamId;
  if (channel) enrichment.conversationKey = channel;
  if (botId) enrichment.senderIsBot = true;
  else if (typeof event.bot_id === "string" || event.subtype === "bot_message") {
    enrichment.senderIsBot = true;
  }
  // A channel reply goes in the thread under the message it answers, which a top-level message
  // starts; the room's stored thread id is only the latest message's.
  enrichment.replyThreadId =
    threadTs ?? (base.isDirect ? null : (stringField(event, "ts") ?? null));
  if (!base.isDirect) {
    // Slack sends both app_mention and message.* for one channel mention and
    // the SDK keeps whichever arrives first, so the plain event relies on the
    // SDK's own mention check. A mention of someone else stays ambient so
    // listen policy still applies.
    enrichment.kind = eventType === "app_mention" || base.mentionsBot ? "mention" : "ambient";
  }
  return enrichment;
}

function slackPlatformError(error: unknown): string | undefined {
  const record = asRecord(error);
  if (record?.code !== "slack_webapi_platform_error") return undefined;
  return stringField(asRecord(record.data) ?? {}, "error");
}
