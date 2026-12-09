import { replaceBareMentions } from "@chat-adapter/shared";
import type { MessagingInboundMessage, MessagingOutbound } from "@rakazo/adapter-kit";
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
    const adapter = lazyChatAdapter("slack", async () => {
      const { createSlackAdapter } = await import("@chat-adapter/slack");
      const slack = createSlackAdapter(config);
      boundInboundMarkdown(slack);
      // Slack's reactions.add fails with already_reacted when a replayed inbound reacts twice.
      const addReaction = slack.addReaction.bind(slack);
      Object.assign(slack, {
        addReaction: (threadId, messageId, emoji) =>
          addReaction(threadId, messageId, emoji).catch((error: unknown) => {
            if (slackPlatformError(error) !== "already_reacted") throw error;
          }),
      } satisfies Pick<Adapter, "addReaction">);
      return slack;
    });
    return {
      provider: "slack",
      outbound: slackOutbound,
      capabilities: { direct: true, groups: true, receipt: "reaction", files: true },
      adapter,
      fetchChannelName: slackChannelNames(adapter),
      enrichTeamRoom: enrichSlackTeamRoom,
      redeliveryKeys: slackRedeliveryKeys,
      isPermanentSendError: (error) => SLACK_PERMANENT_ERRORS.has(slackPlatformError(error) ?? ""),
    };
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
 * Slack errors a retry cannot fix: the bot cannot reach the channel, its token is dead, or its
 * token lacks a scope, such as `files:write` for a reply's file.
 */
const SLACK_PERMANENT_ERRORS = new Set([
  "missing_scope",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "invalid_auth",
  "account_inactive",
  "token_revoked",
]);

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
  if (threadTs) enrichment.replyThreadId = threadTs;
  else enrichment.replyThreadId = null;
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
