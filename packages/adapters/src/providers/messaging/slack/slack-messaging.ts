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
import { boundInboundMarkdown } from "../../../messaging/chat-sdk-surface.js";
import { lazyChatAdapter } from "../../../messaging/lazy-chat-adapter.js";
import { splitMarkdown } from "../../../messaging/markdown-split.js";
import {
  asRecord,
  defineMessagingPlatform,
  MESSAGING_SEND_TIMEOUT_MS,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";
import { postSlackFilesCard, SLACK_CARD_FILES_MAX, slackPlatformError } from "./slack-cards.js";

/** What Slack supports, for both the deployment's own bot and workspace installs. */
export const SLACK_MESSAGING_CAPABILITIES: MessagingCapabilities = {
  direct: true,
  groups: true,
  receipt: "reaction",
  files: true,
  broadcastReply: true,
  messageLinks: true,
  deleteOwnMessage: true,
  buttons: true,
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

export const slackMessaging = defineMessagingPlatform({
  env: {
    slackBotToken: { name: "SLACK_BOT_TOKEN", required: true },
    slackSigningSecret: { name: "SLACK_SIGNING_SECRET", required: true },
  },
  mount(env) {
    const config = {
      botToken: env.slackBotToken,
      signingSecret: env.slackSigningSecret,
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
    const adapter = lazyChatAdapter("slack", async () => {
      const { createSlackAdapter } = await import("@chat-adapter/slack");
      const slack = createSlackAdapter(config);
      // The adapter posts through this client, whichever workspace token it resolves.
      const { chat } = (slack as unknown as { _client: Pick<SlackAdapter["client"], "chat"> })
        ._client;
      const postMessage = chat.postMessage.bind(chat);
      chat.postMessage = ((args: Parameters<typeof postMessage>[0]) =>
        postMessage(
          broadcastReply.getStore() ? ({ ...args, reply_broadcast: true } as typeof args) : args,
        )) as typeof chat.postMessage;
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
      } satisfies Pick<Adapter, "addReaction" | "deleteMessage">);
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
      answerFirst: (request, body) => slackInteraction(request, body) !== undefined,
      cardText: slackCardText,
      isPermanentSendError: (error) =>
        error instanceof SlackRequestError ||
        SLACK_PERMANENT_ERRORS.has(slackPlatformError(error) ?? ""),
      postBroadcast: async (threadId, message) => {
        const slack = slackClient();
        if (!slack.decodeThreadId(threadId).threadTs)
          throw new SlackRequestError("Only a thread reply can be broadcast");
        // The adapter's own post resolves mentions and formats the message as any reply.
        const sent = await broadcastReply.run(true, () => slack.postMessage(threadId, message));
        return { id: typeof sent.id === "string" ? sent.id : "" };
      },
      postFilesCard: (threadId, card, files) =>
        postSlackFilesCard(slackClient(), env.slackBotToken, threadId, card, files),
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
  },
});

/**
 * Card text as Slack shows it literally: its mrkdwn reads `<...>` as links and mentions such as
 * `<!channel>`, so a command or tool input in an approval could otherwise notify or mislead.
 */
function slackCardText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * The interaction a form-encoded Slack request carries, such as a button click, or undefined for
 * any other request. Slack waits three seconds for its answer and never sends it again.
 */
export function slackInteraction(
  request: Request,
  body: string,
): { team?: { id?: string } } | undefined {
  if (!request.headers.get("content-type")?.includes("application/x-www-form-urlencoded"))
    return undefined;
  const payload = new URLSearchParams(body).get("payload");
  if (payload === null) return undefined;
  try {
    return JSON.parse(payload) as { team?: { id?: string } };
  } catch {
    return undefined;
  }
}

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
  buttonFiles: { max: SLACK_CARD_FILES_MAX },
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
