import { createHash } from "node:crypto";
import { TelegramAdapter, TelegramFormatConverter } from "@chat-adapter/telegram";
import type { MessagingOutbound } from "@rakazo/adapter-kit";
import { asRecord, deadlineSignal, withAbort } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { AdapterPostableMessage, CardElement, Root } from "chat";
import {
  convertEmojiPlaceholders,
  isLinkNode,
  parseMarkdown,
  text,
  toPlainText,
  walkAst,
} from "chat";
import type { MessagingPlatform } from "../../../messaging/chat-sdk-surface.js";
import { splitMarkdown } from "../../../messaging/markdown-split.js";
import type { MessagingMountContext } from "../../../messaging/messaging-platform-descriptor.js";
import {
  defineMessagingPlatform,
  mountNamedPlatforms,
  readNamedEnvEntries,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";

/**
 * Both the token and the secret are required: without the secret token the adapter accepts
 * unsigned webhook posts, so a forged update could reach inbound processing.
 */
export const telegramMessaging = defineMessagingPlatform({
  env: {
    telegramBotToken: { name: "TELEGRAM_BOT_TOKEN", required: true },
    telegramWebhookSecret: { name: "TELEGRAM_WEBHOOK_SECRET_TOKEN", required: true },
    /** "off" ignores group and supergroup chats on every Telegram bot, leaving direct chats only. */
    telegramGroups: { name: "TELEGRAM_GROUPS" },
    /** "on" enables Telegram Business mode (business_connection / business_message) on every Telegram bot. */
    telegramBusinessMode: { name: "TELEGRAM_BUSINESS_MODE" },
    /** Extra named Telegram bots (TELEGRAM_BOT_TOKEN_<NAME>), e.g. one per space. */
    telegramBots: { read: telegramBotsFromEnv },
  },
  mount(env, options) {
    return telegramPlatform("telegram", env.telegramBotToken, env.telegramWebhookSecret, {
      ...options,
      groups: telegramGroupsEnabled(env.telegramGroups),
      businessMode: telegramBusinessModeEnabled(env.telegramBusinessMode),
    });
  },
  // Same rules as the default bot; each named bot has its own token and so
  // its own getUpdates slot. The surface maps their native "telegram:" thread
  // ids to "telegram-<name>:" so conversations with each bot stay distinct.
  named(env, options) {
    return mountNamedPlatforms({
      prefix: "telegram",
      defaultMounted: options.defaultMounted,
      defaultKey: env.telegramBotToken?.trim(),
      entries: env.telegramBots,
      keyOf: (bot) => bot.botToken.trim(),
      duplicateWarning: "skipping Telegram bot that reuses another bot's token",
      mount: (provider, bot) => {
        const platform = telegramPlatform(provider, bot.botToken, bot.webhookSecret, {
          ...options,
          groups: telegramGroupsEnabled(env.telegramGroups),
          businessMode: telegramBusinessModeEnabled(env.telegramBusinessMode),
        });
        platform.adapterName = "telegram";
        return platform;
      },
    });
  },
});

/** One extra Telegram bot, mounted as provider `telegram-<name>`. */
export interface TelegramBotCredentials {
  name: string;
  botToken: string;
  webhookSecret: string;
}

const TELEGRAM_NAMED_TOKEN = /^TELEGRAM_BOT_TOKEN_([A-Z0-9]+)$/;

/**
 * Extra Telegram bots from TELEGRAM_BOT_TOKEN_<NAME> plus
 * TELEGRAM_WEBHOOK_SECRET_TOKEN_<NAME>. Each is its own Telegram bot (own
 * token, own getUpdates slot), so one person can link a different Rakazo bot
 * — typically one per space — to each. <NAME> is letters and digits only and
 * becomes the provider id `telegram-<name>` (lowercased), which also names
 * its webhook route. A name with no secret is skipped, like the default bot.
 */
export function telegramBotsFromEnv(
  env: Record<string, string | undefined>,
): TelegramBotCredentials[] {
  return readNamedEnvEntries<TelegramBotCredentials>(
    env,
    TELEGRAM_NAMED_TOKEN,
    (suffix, botToken) => {
      const webhookSecret = env[`TELEGRAM_WEBHOOK_SECRET_TOKEN_${suffix}`]?.trim();
      if (!webhookSecret) return undefined;
      return { botToken, webhookSecret };
    },
  );
}

/** Unset or blank keeps group chats on. Any other value must be one of these, or startup fails. */
function telegramGroupsEnabled(setting: string | undefined): boolean {
  const value = setting?.trim().toLowerCase();
  if (!value || value === "on" || value === "true" || value === "1") return true;
  if (value === "off" || value === "false" || value === "0") return false;
  throw new Error("TELEGRAM_GROUPS must be on or off");
}

/** Unset or blank keeps Business mode off. Any other value must be one of these, or startup fails. */
function telegramBusinessModeEnabled(setting: string | undefined): boolean {
  const value = setting?.trim().toLowerCase();
  if (!value || value === "off" || value === "false" || value === "0") return false;
  if (value === "on" || value === "true" || value === "1") return true;
  throw new Error("TELEGRAM_BUSINESS_MODE must be on or off");
}

function telegramPlatform(
  provider: string,
  botToken: string,
  secretToken: string,
  options: MessagingMountContext & { groups: boolean; businessMode: boolean },
): MessagingPlatform {
  const adapter = new TelegramAdapterWithLinkAddresses({
    botToken,
    secretToken,
    // Auto mode long-polls when no webhook is registered, for deployments
    // without a public HTTPS endpoint. Only the API process may poll: it
    // owns the inbound sink, and Telegram allows one getUpdates per bot.
    mode: options.pollInboundMessages ? "auto" : "webhook",
    businessMode: options.businessMode,
  });
  return {
    provider,
    outbound: telegramOutbound,
    get address() {
      return adapter.verifiedLinkAddress;
    },
    resolveAddress: (signal) => adapter.resolveLinkAddress(signal),
    capabilities: { direct: true, groups: options.groups, receipt: null, files: true },
    ...withTelegramRedelivery(adapter),
    ...telegramGroupHooks(adapter),
    enrichTeamRoom: (raw, base) => telegramBusinessEnrichment(adapter, raw, base),
    isPermanentSendError: isTelegramRefusal,
  };
}

/** Public destination only; credentials must never become a displayed address. */
function telegramLinkAddress(username: string | undefined): string | undefined {
  if (!username?.trim()) return undefined;
  const name = username.trim().replace(/^@/, "");
  if (!/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(name)) {
    getLogger().warn("ignoring invalid Telegram bot username");
    return undefined;
  }
  return `@${name}`;
}

/**
 * The key the Telegram adapter claims each webhook update under (chat-adapter
 * 4.43), released when processing fails so Telegram's retry is processed. The
 * redelivery test fails if an SDK upgrade moves it.
 */
function withTelegramRedelivery(adapter: TelegramAdapter) {
  return {
    adapter,
    redeliveryKeys: (payload: unknown) => {
      const scope = createHash("sha256").update(adapter.botUserId!).digest("hex");
      return [`${adapter.name}:webhook-update:${scope}:${asRecord(payload)?.update_id}`];
    },
  };
}

const telegramFormat = new TelegramFormatConverter();

/**
 * The plain text sent when Telegram rejects a reply's formatting. Plain text drops the address of
 * a link or image, so each is written after its label first. `ast` is rewritten.
 */
export function telegramFallbackText(
  markdown: string,
  ast: Root = parseMarkdown(markdown),
): string {
  const plainText = toPlainText(
    walkAst(ast, (node) => {
      const link = isLinkNode(node);
      if (!link && node.type !== "image") return node;
      const label = link
        ? toPlainText({ type: "root", children: [{ type: "paragraph", children: node.children }] })
        : (node.alt ?? "");
      if (!label) return text(node.url);
      const bare = node.url.replace(/^(?:https?:\/\/|mailto:)/, "");
      if (label === node.url || label === bare || label === bare.replace(/\/$/, "")) {
        return text(label);
      }
      return text(`${label} (${node.url})`);
    }),
  );
  return plainText.trim() ? plainText : markdown;
}

/** Authenticated linking identity and plain-text rendering absent from the SDK surface. */
class TelegramAdapterWithLinkAddresses extends TelegramAdapter {
  verifiedLinkAddress: string | undefined;
  private addressLookup: Promise<string | undefined> | undefined;
  private nextAddressLookupAt = 0;
  private identityLookupVersion = 0;
  private readonly businessOwners = new Map<string, string>();

  businessOwnerId(connectionId: string): string | undefined {
    return this.businessOwners.get(connectionId);
  }

  private rememberBusinessOwner(connectionId: string, ownerId: number | string | undefined): void {
    if (ownerId === undefined) return;
    const key = String(connectionId);
    if (this.businessOwners.has(key)) this.businessOwners.delete(key);
    else if (this.businessOwners.size >= 2_000) {
      const oldest = this.businessOwners.keys().next().value;
      if (oldest !== undefined) this.businessOwners.delete(oldest);
    }
    this.businessOwners.set(key, String(ownerId));
  }

  protected override async cacheBusinessConnection(
    connection: Parameters<TelegramAdapter["cacheBusinessConnection"]>[0],
  ): Promise<void> {
    this.rememberBusinessOwner(connection.id, connection.user?.id);
    await super.cacheBusinessConnection(connection);
  }

  protected override async resolveBusinessConnection(
    connectionId: string,
  ): ReturnType<TelegramAdapter["resolveBusinessConnection"]> {
    const connection = await super.resolveBusinessConnection(connectionId);
    this.rememberBusinessOwner(connection.id, connection.user?.id);
    return connection;
  }

  async resolveLinkAddress(signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted();
    if (Date.now() < this.nextAddressLookupAt) return this.verifiedLinkAddress;
    this.addressLookup ??= this.telegramFetch("getMe", undefined, {
      signal: deadlineSignal(10_000),
    })
      .then(
        () => this.verifiedLinkAddress,
        () => {
          // Provider failures can include credential-bearing request URLs.
          throw new Error("Messaging link address unavailable");
        },
      )
      .finally(() => {
        this.addressLookup = undefined;
      });
    return signal ? withAbort(this.addressLookup, signal) : this.addressLookup;
  }

  /**
   * Rakazo handles no commands, so each reaches the bot as a message, a deep link's
   * "/start <code>" included. A bare "/start" only opens the chat, so it stays unanswered.
   */
  protected override parseSlashCommand(
    message: Parameters<TelegramAdapter["parseSlashCommand"]>[0],
  ): ReturnType<TelegramAdapter["parseSlashCommand"]> {
    const command = super.parseSlashCommand(message);
    return command?.command === "/start" && !command.text ? command : null;
  }

  protected override async telegramFetch<TResult>(
    method: string,
    payload?: Record<string, unknown> | FormData,
    request?: { signal?: AbortSignal },
  ): Promise<TResult> {
    if (method !== "getMe") return super.telegramFetch<TResult>(method, payload, request);
    const version = ++this.identityLookupVersion;
    try {
      const result = await super.telegramFetch<TResult>(method, payload, request);
      if (version !== this.identityLookupVersion) return result;
      const identity = asRecord(result);
      this.verifiedLinkAddress = telegramLinkAddress(
        identity ? stringField(identity, "username") : undefined,
      );
      // Reuse authenticated identity briefly; failures never retain a destination.
      this.nextAddressLookupAt = Date.now() + (this.verifiedLinkAddress ? 300_000 : 30_000);
      // The SDK may read a legacy username override from the environment.
      if (this.verifiedLinkAddress) this._userName = this.verifiedLinkAddress.slice(1);
      return result;
    } catch (error) {
      if (version === this.identityLookupVersion) {
        this.verifiedLinkAddress = undefined;
        this.nextAddressLookupAt = Date.now() + 30_000;
      }
      throw error;
    }
  }

  protected override renderPlainTextMessage(
    message: AdapterPostableMessage,
    card: CardElement | null,
  ): string {
    return !card && typeof message === "object" && "markdown" in message
      ? telegramFallbackText(message.markdown)
      : super.renderPlainTextMessage(message, card);
  }

  /**
   * The SDK gives a video note, its message's only file, no type. The Bot API says it is MPEG4.
   * An animated or video sticker has no file type Rakazo accepts, so its emoji is the message.
   */
  protected override extractAttachments(
    message: Parameters<TelegramAdapter["extractAttachments"]>[0],
  ): ReturnType<TelegramAdapter["extractAttachments"]> {
    if (message.sticker?.is_animated || message.sticker?.is_video) return [];
    const attachments = super.extractAttachments(message);
    return message.video_note
      ? attachments.map((file) => ({ ...file, name: "video-note.mp4", mimeType: "video/mp4" }))
      : attachments;
  }
}

/**
 * Both texts the adapter may send for a Markdown part, as it renders them: MarkdownV2, and the
 * plain text it falls back to when Telegram rejects that. It truncates either past the limit.
 */
export function telegramPayloads(markdown: string): string[] {
  const ast = parseMarkdown(markdown);
  // The fallback rewrites the tree, so the formatted text is rendered first.
  return [telegramFormat.fromAst(ast), telegramFallbackText(markdown, ast)].map((text) =>
    convertEmojiPlaceholders(text, "gchat"),
  );
}

/**
 * Telegram refusals the adapter maps from 4xx: 400 ValidationError, 401 AuthenticationError,
 * 403 PermissionError (the user blocked the bot) and 404 ResourceNotFoundError. A 429 arrives as
 * AdapterRateLimitError and stays retryable.
 */
const TELEGRAM_REFUSALS = new Set([
  "ValidationError",
  "AuthenticationError",
  "PermissionError",
  "ResourceNotFoundError",
]);

function isTelegramRefusal(error: unknown): boolean {
  return error instanceof Error && TELEGRAM_REFUSALS.has(error.name);
}

/** Telegram caps a text message at 4096 UTF-16 units. */
const TELEGRAM_TEXT_LIMIT = 4096;

/** Telegram Bot API limits: photos up to 10 MB, any upload up to 50 MB. */
const TELEGRAM_PHOTO_MAX_BYTES = 10_000_000;
const TELEGRAM_UPLOAD_MAX_BYTES = 50_000_000;
const TELEGRAM_PHOTO_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/**
 * Telegram converts Markdown, retries a rejected format as plain text, splits at its own limit,
 * shows a common image format under the photo limit inline, and refuses any larger upload.
 */
export const telegramOutbound: MessagingOutbound = {
  markdown: true,
  split: (body) => splitMarkdown(body, { limit: TELEGRAM_TEXT_LIMIT, sent: telegramPayloads }),
  attachmentLimitBytes: TELEGRAM_UPLOAD_MAX_BYTES,
  photo: { maxBytes: TELEGRAM_PHOTO_MAX_BYTES, types: TELEGRAM_PHOTO_TYPES },
};

/**
 * Group facts shared by every Telegram bot mount. Telegram names no roster,
 * so `participants` stays unset: channel members accumulate from the senders
 * seen, and a rosterless event never sweeps anyone out. Departures arrive one
 * service message at a time instead.
 */
function telegramGroupHooks(adapter: { readonly botUserId?: string }) {
  return {
    channelName: (raw: unknown) =>
      stringField(asRecord(asRecord(raw)?.chat) ?? {}, "title") ?? null,
    acceptsGroup: (raw: unknown) => asRecord(asRecord(raw)?.chat)?.type !== "channel",
    normalizeThreadId: telegramGroupThreadId,
    departures: (raw: unknown) => telegramDepartures(raw, adapter),
  };
}

/**
 * A `left_chat_member` service message names who left or was removed. When
 * that member is this mount's own bot, the whole channel ends: Telegram
 * delivers nothing from a chat the bot is no longer in.
 */
function telegramDepartures(
  raw: unknown,
  adapter: { readonly botUserId?: string },
): { addresses: string[]; botLeft: boolean } | undefined {
  const id = asRecord(asRecord(raw)?.left_chat_member)?.id;
  if (typeof id !== "number" && typeof id !== "string") return undefined;
  return adapter.botUserId === String(id)
    ? { addresses: [], botLeft: true }
    : { addresses: [String(id)], botLeft: false };
}

/**
 * A forum topic (`is_topic_message`) is its own conversation; a plain reply's
 * message thread id is not, so it collapses onto the group. Business thread
 * ids (`telegram:biz:<id>:<chat>`) have four segments and pass through.
 */
function telegramGroupThreadId(threadId: string, raw: unknown): string {
  if (asRecord(raw)?.is_topic_message === true) return threadId;
  const parts = threadId.split(":");
  return parts.length === 3 && parts[0] === "telegram" ? `${parts[0]}:${parts[1]}` : threadId;
}

/**
 * Telegram Business messages arrive on behalf of a connected business account
 * owner (`connection.user.id`), from an external contact (`base.from`). Tag
 * them with the owner's address and conversation metadata so runtime routes
 * each contact to its own external conversation under the owner's linked bot.
 */
function telegramBusinessEnrichment(
  adapter: Pick<TelegramAdapterWithLinkAddresses, "businessOwnerId">,
  raw: unknown,
  base: { from: string; fromLabel: string | null },
) {
  const record = asRecord(raw);
  const connectionId = record ? stringField(record, "business_connection_id") : undefined;
  if (!connectionId) return {};
  const ownerAddress = adapter.businessOwnerId(connectionId);
  const chatId = asRecord(record?.chat)?.id;
  const conversationKey =
    typeof chatId === "number" || typeof chatId === "string" ? String(chatId) : base.from;
  return {
    ...(ownerAddress ? { businessOwnerAddress: ownerAddress } : {}),
    workspaceId: `biz:${connectionId}`,
    conversationKey,
    channelName: base.fromLabel ?? base.from,
    kind: "direct" as const,
    replyThreadId: null,
  };
}
