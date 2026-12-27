import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createMemoryState } from "@chat-adapter/state-memory";
import type {
  AdapterContext,
  AdapterDescriptor,
  MessagingInboundAttachment,
  MessagingInboundEvent,
  MessagingInboundMessage,
  MessagingOutbound,
  MessagingOutboundAttachment,
  MessagingOutboundStatus,
  MessagingPlatformDescriptor,
  MessagingReceipt,
  MessagingSendRequest,
  MessagingSendResult,
  MessagingSurface,
} from "@rakazo/adapter-kit";

import { trimEndChars } from "@rakazo/contracts";
import { deadlineSignal, MAX_RETRY_AFTER_MS, withAbort } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Adapter, Attachment, Message, PostableMarkdown, Root, Thread } from "chat";
import { Chat, isLinkNode, paragraph, parseMarkdown, root, text, toPlainText, walkAst } from "chat";
import { getLarkTextParts } from "../providers/messaging/lark/text-parts.js";
import { retryAfterSeconds } from "./http-send-error.js";
import { transportVerifiesSender } from "./imessage-platform.js";

/** Link destinations, omitting platforms that cannot currently verify one. */
export function messagingAddresses(
  platforms: readonly Pick<MessagingPlatformDescriptor, "provider" | "address">[],
): Record<string, string> {
  return Object.fromEntries(
    platforms.flatMap(({ provider, address }) => (address ? [[provider, address]] : [])),
  );
}

/**
 * Per-webhook drain of Chat SDK waitUntil work, plus the Chat dedupe keys of
 * messages the inbound sink failed on.
 */
const webhookDrain = new AsyncLocalStorage<{
  pending: Promise<unknown>[];
  failedKeys: string[];
  markdownChars: number;
}>();

/**
 * Markdown parsing is superlinear on hostile text (unmatched emphasis, deep
 * quotes), so past this many characters in one webhook the text stays literal.
 */
export const INBOUND_MARKDOWN_MAX_CHARS = 8_000;

/** Bound the adapter's inbound text-to-markdown parsing per webhook; sends are untouched. */
export function boundInboundMarkdown(adapter: Adapter): void {
  const converter = (adapter as unknown as { formatConverter: { toAst(value: string): Root } })
    .formatConverter;
  const toAst = converter.toAst.bind(converter);
  converter.toAst = (value) => {
    const drain = webhookDrain.getStore();
    if (!drain) return toAst(value);
    drain.markdownChars += value.length;
    if (drain.markdownChars <= INBOUND_MARKDOWN_MAX_CHARS) {
      try {
        return toAst(value);
      } catch {
        // Deep nesting overflows the parser's stack.
      }
    }
    return root([paragraph([text(value)])]);
  };
}

/** Inbound webhook bodies larger than this are rejected before parsing. */
export const MESSAGING_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;

/**
 * One messaging platform mounted on the surface. The Chat SDK adapter owns
 * webhook verification, payload translation, and platform API calls; the
 * extra hooks cover the few per-platform facts the SDK does not surface.
 */
export interface MessagingPlatform extends MessagingPlatformDescriptor {
  adapter: Adapter;
  /**
   * The adapter's own thread-id prefix when it differs from `provider`, so
   * one adapter type can mount more than once (one Telegram bot per space:
   * "telegram-work"). Rakazo only ever sees `provider`-prefixed thread ids;
   * the adapter keeps its native ones. Defaults to `provider`.
   */
  adapterName?: string;
  /** Refresh an authenticated public destination without starting an inbound receiver. */
  resolveAddress?: (signal?: AbortSignal) => Promise<string | undefined>;
  /** Deterministic 1:1 thread id for platforms without openDM (sendblue). */
  directThreadId?: (address: string) => string;
  /** Delivery-status events the Chat SDK drops (sendblue is_outbound posts, WhatsApp statuses). */
  peekStatuses?: (payload: unknown) => MessagingOutboundStatus[];
  /**
   * The size of an inbound file the adapter left unreported, asked of the platform before the
   * webhook is answered, so a file over the limit is refused without downloading it (WhatsApp's
   * media lookup). Undefined when the platform cannot tell.
   */
  attachmentSize?: (attachment: Attachment, signal: AbortSignal) => Promise<number | undefined>;
  /**
   * State keys the adapter writes to drop vendor redeliveries of a webhook
   * (Slack's per-event marker). Cleared when the inbound sink fails so the
   * vendor's retry is processed instead of acknowledged and dropped.
   */
  redeliveryKeys?: (payload: unknown) => string[];
  /** Send errors that retrying cannot fix (unknown channel, blocked bot, revoked token). */
  isPermanentSendError?: (error: unknown) => boolean;
  /**
   * Posts with a key the vendor deduplicates on, for platforms whose API takes one, so a send
   * repeated after a lost answer arrives once. `threadId` is the adapter's own.
   */
  postOnce?: (
    threadId: string,
    message: string | PostableMarkdown,
    idempotencyKey: string,
  ) => Promise<{ id: string; transport?: string }>;
  /**
   * Posts a thread reply that also shows in the parent channel, for platforms with
   * `broadcastReply`. `threadId` is the adapter's own.
   */
  postBroadcast?: (threadId: string, message: string | PostableMarkdown) => Promise<{ id: string }>;
  /** Runs `post` so its messages show `botName` as their author. */
  postAs?: <T>(botName: string, post: () => Promise<T>) => Promise<T>;
  /** A link that opens a message, for platforms with `messageLinks`; null when none is found. */
  getMessageLink?: (threadId: string, handle: string) => Promise<string | null>;
  /**
   * Send-time eligibility check for a direct recipient (re-run on retries, e.g. market or pilot
   * allowlist checks). Returning false permanently suppresses the send.
   */
  isOutboundAllowed?: (target: {
    address: string;
    lastInboundAt: Date | null;
  }) => boolean | Promise<boolean>;
  /**
   * Provider-reported timestamp of an inbound message when trustworthy; avoids letting a delayed
   * webhook replay extend a customer reply window.
   */
  sentAt?: (raw: unknown) => Date | null;
  /** Group roster addresses from the raw inbound payload, excluding our line. */
  participants?: (raw: unknown) => string[];
  /**
   * When the raw payload says its roster was current, when the platform reports
   * a time for the event; null when it reports none, so no comparison happens.
   */
  rosterAt?: (raw: unknown) => Date | null;
  /**
   * Member departures one raw payload reports, for platforms that send
   * per-event leave notices instead of a roster (Telegram service messages).
   * `botLeft` marks our own bot leaving the conversation; undefined when the
   * payload reports no departure.
   */
  departures?: (raw: unknown) => { addresses: string[]; botLeft: boolean } | undefined;
  channelName?: (raw: unknown) => string | null;
  /**
   * Looks up a group conversation's current metadata (display name and/or roster) when its raw
   * payload carries none, so removed members stop receiving new group messages. `threadId` is the
   * adapter's own.
   */
  fetchGroupInfo?: (threadId: string) => Promise<{
    channelName?: string | null;
    participants?: string[];
    rosterAt?: Date;
  } | null>;
  /**
   * Looks up a group conversation's name when its raw payload carries none (Slack events name
   * only the channel id). `threadId` is the adapter's own.
   */
  fetchChannelName?: (threadId: string) => Promise<string | null>;
  /**
   * Group-shaped raw payloads this platform still refuses (Telegram broadcast
   * channel posts, which are not group conversations). Omitted by platforms
   * that take every group message.
   */
  acceptsGroup?: (raw: unknown) => boolean;
  /**
   * Rewrites the adapter's native thread id for Rakazo thread identity when
   * the SDK's granularity differs from the platform's conversations: Telegram
   * marks a non-forum reply with the reply root as its message thread id,
   * which is still the group's own conversation.
   */
  normalizeThreadId?: (threadId: string, raw: unknown) => string;
  /** User-facing transport carried by the raw message when it differs from the provider. */
  transport?: (raw: unknown) => string | null;
  /**
   * Optional team-room enrichment (workspace id, mention/ambient kind, bot
   * sender, reply thread) derived from the raw platform payload.
   */
  enrichTeamRoom?: (
    raw: unknown,
    base: MessagingInboundMessage,
  ) => Partial<MessagingInboundMessage>;
}

/** One mounted platform with its own Chat SDK instance. */
interface MountedPlatform {
  platform: MessagingPlatform;
  /** The adapter's native thread-id prefix (see MessagingPlatform.adapterName). */
  adapterName: string;
  chat: Chat<Record<string, Adapter>>;
}

/**
 * MessagingSurface over the Chat SDK (github.com/vercel/chat): one bot
 * presence per mounted platform. Orchestration stays upstream — this class
 * only translates between Chat SDK events/calls and the provider-neutral
 * contract.
 *
 * Each platform gets its own Chat instance: the SDK routes thread ids by
 * their adapter-name prefix, so two adapters of the same type (two Telegram
 * bots, both minting "telegram:<chatId>") cannot share one instance. The
 * surface rewrites that prefix to the platform's provider at the boundary.
 */
export class ChatSdkMessagingSurface implements MessagingSurface {
  private readonly byProvider = new Map<string, MountedPlatform>();
  private sink: ((event: MessagingInboundEvent) => Promise<void>) | undefined;
  private initialized: Promise<void> | undefined;
  private receiving = true;

  constructor(platforms: MessagingPlatform[], options: { userName?: string } = {}) {
    if (platforms.length === 0) throw new Error("ChatSdkMessagingSurface needs >=1 platform");
    for (const platform of platforms) {
      if (this.byProvider.has(platform.provider)) {
        throw new Error(`Duplicate messaging provider: ${platform.provider}`);
      }
      const adapterName = platform.adapterName ?? platform.provider;
      const chat = new Chat({
        userName: options.userName ?? "rakazo",
        adapters: { [adapterName]: platform.adapter },
        state: createMemoryState(),
        // The SDK default ("drop") takes a per-conversation lock and discards
        // any message that arrives while it is held — and the LockError is
        // swallowed into waitUntil, so the webhook still ACKs 200 and the
        // vendor never retries. Two texts in quick succession would lose the
        // second. Each inbound message already runs inside its own webhook's
        // waitUntil task, so process them independently and let the per-message
        // client nonce downstream handle replay.
        concurrency: "concurrent",
      });
      const mounted: MountedPlatform = { platform, adapterName, chat };
      this.byProvider.set(platform.provider, mounted);
      const send = async (thread: Thread, message: Message, edited: boolean) => {
        if (
          platform.provider === "slack" &&
          message.isMention &&
          message.attachments.length > 0 &&
          inboundAttachments(message).length === 0 &&
          (edited || (message.raw as { type?: unknown }).type === "app_mention")
        ) {
          try {
            const fetchMessage = platform.adapter.fetchMessage;
            if (!fetchMessage) throw new Error("Slack adapter cannot hydrate mention attachments");
            const fetched = await fetchMessage.call(platform.adapter, thread.id, message.id);
            if (!fetched || inboundAttachments(fetched).length === 0) {
              throw new Error("Slack mention attachments are not available from message history");
            }
            // Preserve the mention’s routing metadata while replacing the
            // incomplete file stubs with Slack's authenticated history objects.
            message.attachments = fetched.attachments;
          } catch {
            // Missing scopes, deleted files, or unavailable history must not
            // prevent the mention text and original file URLs from arriving.
            getLogger().warn(
              "Slack mention attachment hydration failed; delivering original message",
            );
          }
        }
        await fillAttachmentSizes(platform, message);
        const inbound = this.toInbound(mounted, thread.id, thread.isDM, message, edited);
        if (!inbound) return;
        const event = inbound.isDirect
          ? inbound
          : await enrichGroupMetadata(platform, thread.id, inbound);
        try {
          await this.sink?.(event);
        } catch (error) {
          // processMessage hands waitUntil a swallowed promise, so track
          // sink failures here, turn them into HTTP 5xx, and
          // clear the SDK dedupe key so Slack's retry can process the message.
          webhookDrain.getStore()?.failedKeys.push(chatDedupeKey(platform.adapter, message.id));
          throw error;
        }
      };
      const deliver = (thread: Thread, message: Message) => send(thread, message, false);
      // Priority routing makes these disjoint: DMs, then @-mentions in
      // unsubscribed threads, then the catch-all pattern for everything else.
      // Subscribed threads skip the catch-all and only fire onSubscribedMessage
      // (chat SDK docs / dispatchToHandlersWithSignal); register deliver there too.
      chat.onDirectMessage(deliver);
      chat.onNewMention(deliver);
      chat.onSubscribedMessage(deliver);
      chat.onNewMessage(/(?:)/, deliver);
      // Slack sends no app_mention for an edit, so an edit that adds the bot's mention arrives
      // only here. It goes on as that message's mention, under the message's own id.
      chat.onMessageUpdated(async (thread, message, previous) => {
        if (thread.isDM || message.isMention !== true || previous?.isMention !== false) return;
        await send(thread, message, true);
      });
    }
  }

  describe(): AdapterDescriptor<{ providers: string[] }> {
    return {
      id: "chat-sdk",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { providers: [...this.byProvider.keys()] },
    };
  }

  platforms(): MessagingPlatformDescriptor[] {
    return [...this.byProvider.values()].map(({ platform }) => ({
      provider: platform.provider,
      capabilities: platform.capabilities,
      ...(platform.outbound ? { outbound: platform.outbound } : {}),
      address: platform.address,
    }));
  }

  describePlatform(provider: string): MessagingPlatformDescriptor | undefined {
    const mounted = this.byProvider.get(provider);
    if (!mounted) return undefined;
    const { platform } = mounted;
    return {
      provider: platform.provider,
      capabilities: platform.capabilities,
      ...(platform.outbound ? { outbound: platform.outbound } : {}),
      address: platform.address,
    };
  }

  async resolveAddresses(signal?: AbortSignal): Promise<Record<string, string>> {
    const platforms = await Promise.all(
      [...this.byProvider.values()].map(async ({ platform }) => {
        const address = platform.resolveAddress
          ? await bestEffort(
              "resolve messaging link address",
              platform.resolveAddress(signal),
              signal,
            )
          : platform.address;
        return { provider: platform.provider, address };
      }),
    );
    return messagingAddresses(platforms);
  }

  canSendDirect(
    provider: string,
    target: { address: string; lastInboundAt: Date | null },
  ): Promise<boolean> | boolean {
    const mounted = this.byProvider.get(provider);
    return mounted?.platform.isOutboundAllowed?.(target) ?? true;
  }

  onInbound(sink: (event: MessagingInboundEvent) => Promise<void>): void {
    this.sink = sink;
  }

  handleWebhook(provider: string, request: Request): Promise<Response> | null {
    const mounted = this.byProvider.get(provider);
    if (!mounted) return null;
    return this.dispatchWebhook(mounted, request);
  }

  /**
   * No Chat SDK adapter's post takes an abort signal, so a post that has started runs to its end
   * (Slack and Sendblue clients bound it themselves). The signal stops a post that has not.
   */
  async sendToThread(
    request: MessagingSendRequest,
    context: AdapterContext,
  ): Promise<MessagingSendResult> {
    const mounted = this.mountedForThread(request.threadId);
    await this.ensureInitialized();
    context.signal.throwIfAborted();
    const outbound = mounted.platform.outbound;
    const { attachment } = request;
    if (
      outbound?.attachmentLimitBytes !== undefined &&
      attachment &&
      attachment.data.byteLength > outbound.attachmentLimitBytes
    ) {
      throw new MessagingSendError(new Error("File is larger than the platform accepts"), {
        permanent: true,
        retryAfterMs: null,
      });
    }
    const { postBroadcast } = mounted.platform;
    if (request.broadcastToChannel) {
      if (attachment) throw permanentSendError("Broadcast replies do not support file attachments");
      if (!mounted.platform.capabilities.broadcastReply || !postBroadcast)
        throw permanentSendError("Platform does not support broadcasting thread replies");
    }
    const text = outbound?.markdown ? { markdown: request.body } : request.body;
    try {
      const threadId = toAdapterThreadId(mounted, request.threadId);
      const { postAs, postOnce } = mounted.platform;
      const post = async () =>
        request.broadcastToChannel
          ? await postBroadcast!(threadId, text)
          : postOnce && request.idempotencyKey && !attachment
            ? await postOnce(threadId, text, request.idempotencyKey)
            : await mounted.chat
                .thread(threadId)
                .post(
                  attachment ? attachmentMessage(outbound?.photo, request.body, attachment) : text,
                );
      const sent = await (request.botName && postAs ? postAs(request.botName, post) : post());
      const handle = "id" in sent && typeof sent.id === "string" ? sent.id : "";
      const transport =
        "transport" in sent && typeof sent.transport === "string" ? sent.transport : undefined;
      return { handle, ...(transport ? { transport } : {}) };
    } catch (error) {
      throw sendError(mounted.platform, error);
    }
  }

  async openDirectThread(
    provider: string,
    address: string,
    _context: AdapterContext,
  ): Promise<string> {
    const mounted = this.byProvider.get(provider);
    if (!mounted) throw new Error(`Unknown messaging provider: ${provider}`);
    const { platform } = mounted;
    if (platform.directThreadId) return platform.directThreadId(address);
    await this.ensureInitialized();
    if (!platform.adapter.openDM) {
      throw new Error(`${provider} cannot open direct conversations`);
    }
    try {
      return toProviderThreadId(mounted, await platform.adapter.openDM(address));
    } catch (error) {
      throw sendError(platform, error);
    }
  }

  async acknowledge(threadId: string, handle: string, context: AdapterContext): Promise<void> {
    const mounted = this.byProvider.get(providerOfThreadId(threadId));
    const receipt = mounted?.platform.capabilities.receipt;
    if (!mounted || !receipt) return;
    await this.ensureInitialized();
    const { platform } = mounted;
    const adapterThreadId = toAdapterThreadId(mounted, threadId);
    const sends: Record<MessagingReceipt, () => Promise<void>> = {
      typing: () => platform.adapter.startTyping(adapterThreadId),
      reaction: () => platform.adapter.addReaction(adapterThreadId, handle, "eyes"),
    };
    // The Chat SDK adapter API takes no abort signal, so the underlying
    // request cannot be cancelled — but the caller's wait is still bounded.
    await raceWithSignal(sends[receipt](), context.signal);
  }

  async completeReceipt(threadId: string, handle: string, context: AdapterContext): Promise<void> {
    const mounted = this.byProvider.get(providerOfThreadId(threadId));
    if (mounted?.platform.capabilities.receipt !== "reaction") return;
    await this.ensureInitialized();
    const { platform } = mounted;
    const adapterThreadId = toAdapterThreadId(mounted, threadId);
    await raceWithSignal(
      (async () => {
        await platform.adapter.removeReaction(adapterThreadId, handle, "eyes");
        await platform.adapter.addReaction(adapterThreadId, handle, "white_check_mark");
      })(),
      context.signal,
    );
  }

  async getMessageLink(
    threadId: string,
    handle: string,
    context: AdapterContext,
  ): Promise<string | null> {
    const mounted = this.byProvider.get(providerOfThreadId(threadId));
    const getMessageLink = mounted?.platform.getMessageLink;
    if (!mounted?.platform.capabilities.messageLinks || !getMessageLink) return null;
    await this.ensureInitialized();
    context.signal.throwIfAborted();
    try {
      return await raceWithSignal(
        getMessageLink(toAdapterThreadId(mounted, threadId), handle),
        context.signal,
      );
    } catch (error) {
      throw sendError(mounted.platform, error);
    }
  }

  async deleteMessage(threadId: string, handle: string, context: AdapterContext): Promise<boolean> {
    const mounted = this.byProvider.get(providerOfThreadId(threadId));
    if (!mounted?.platform.capabilities.deleteOwnMessage) return false;
    const { adapter } = mounted.platform;
    await this.ensureInitialized();
    context.signal.throwIfAborted();
    try {
      await raceWithSignal(
        adapter.deleteMessage(toAdapterThreadId(mounted, threadId), handle),
        context.signal,
      );
    } catch (error) {
      throw sendError(mounted.platform, error);
    }
    return true;
  }

  async fetchThreadHistory(
    threadId: string,
    options: { before: string; limit: number },
    context: AdapterContext,
  ): Promise<MessagingInboundMessage[]> {
    const mounted = this.byProvider.get(providerOfThreadId(threadId));
    if (!mounted) return [];
    await this.ensureInitialized();
    const adapterThreadId = toAdapterThreadId(mounted, threadId);
    const fetched = await raceWithSignal(
      mounted.platform.adapter.fetchMessages(adapterThreadId, {
        limit: options.limit + 1,
        direction: "backward",
      }),
      context.signal,
    );
    const end = fetched.messages.findIndex((message) => message.id === options.before);
    if (end < 0) return [];
    const isDirect = mounted.platform.adapter.isDM?.(adapterThreadId) ?? false;
    return fetched.messages
      .slice(0, end)
      .slice(-options.limit)
      .flatMap((message) => this.toInbound(mounted, adapterThreadId, isDirect, message) ?? []);
  }

  /**
   * Proactively start the underlying Chat SDK instance. Webhook handling
   * and outbound sends already trigger this lazily (see ensureInitialized
   * below), but a polling-mode adapter (Telegram in "auto" mode with no
   * public webhook URL registered) needs its pull loop running before the
   * first inbound message can ever arrive, so long-running hosts call this
   * explicitly at startup instead of waiting on the first send.
   */
  async initialize(): Promise<void> {
    await this.ensureInitialized();
  }

  /** Stops getUpdates polling; a send that starts the surface later leaves it stopped. */
  async stopReceiving(): Promise<void> {
    // A start still in flight stops polling itself once it finishes.
    this.receiving = false;
    await this.stopPollingAdapters();
  }

  /**
   * Stop Telegram getUpdates before exit. Chat.shutdown() only calls
   * adapter.disconnect(), which Telegram does not implement.
   */
  async shutdown(): Promise<void> {
    const pending = this.initialized;
    this.initialized = undefined;
    if (pending) await pending.catch(() => undefined);
    await this.stopPollingAdapters();
    await this.shutdownChats();
  }

  private ensureInitialized(): Promise<void> {
    // Webhook handling initializes lazily inside the Chat SDK; proactive
    // sends from job runners need the explicit call. Chat keeps a rejected
    // initPromise until shutdown(), so clear that before allowing a retry.
    if (!this.initialized) {
      const chats = [...this.byProvider.values()].map(({ chat }) => chat.initialize());
      this.initialized = Promise.all(chats).then(
        async () => {
          if (!this.receiving) await this.stopPollingAdapters();
        },
        async (error: unknown) => {
          try {
            // Telegram may already be polling if another platform's
            // initialize failed after Telegram's started getUpdates.
            await Promise.allSettled(chats);
            await this.stopPollingAdapters();
            await this.shutdownChats();
          } finally {
            this.initialized = undefined;
          }
          throw error;
        },
      );
    }
    return this.initialized;
  }

  private async stopPollingAdapters(): Promise<void> {
    for (const { platform } of this.byProvider.values()) {
      const adapter = platform.adapter as { stopPolling?: () => Promise<void> };
      await adapter.stopPolling?.().catch(() => undefined);
    }
  }

  private async shutdownChats(): Promise<void> {
    for (const { chat } of this.byProvider.values()) {
      // Best-effort: also resets Chat's cached init failure.
      await (chat as { shutdown?: () => Promise<void> }).shutdown?.().catch(() => undefined);
    }
  }

  private mountedForThread(threadId: string): MountedPlatform {
    const mounted = this.byProvider.get(providerOfThreadId(threadId));
    if (!mounted) throw new Error(`No messaging provider mounted for thread ${threadId}`);
    return mounted;
  }

  private async dispatchWebhook(mounted: MountedPlatform, request: Request): Promise<Response> {
    const { platform, adapterName, chat } = mounted;
    const declared = Number(request.headers.get("content-length") ?? 0);
    if (declared > MESSAGING_WEBHOOK_MAX_BODY_BYTES) {
      return new Response("Payload too large", { status: 413 });
    }
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const body = hasBody ? await readBoundedText(request, MESSAGING_WEBHOOK_MAX_BODY_BYTES) : "";
    if (body === null) {
      return new Response("Payload too large", { status: 413 });
    }
    const forwarded = hasBody
      ? new Request(request.url, { method: request.method, headers: request.headers, body })
      : request;
    // Real Chat SDK adapters fire processMessage without awaiting it; they
    // only register the work via waitUntil. Drain that work before ACKing so
    // a vendor 200 cannot race ahead of provision/enqueue, and surface sink
    // failures as 5xx so the vendor retries.
    const drain = {
      pending: [] as Promise<unknown>[],
      failedKeys: [] as string[],
      markdownChars: 0,
    };
    const response = await webhookDrain.run(drain, async () => {
      const adapterResponse = await chat.webhooks[adapterName]!(forwarded, {
        waitUntil: (task) => {
          drain.pending.push(task);
        },
      });
      await Promise.all(drain.pending);
      return adapterResponse;
    });
    const payload = parseJson(body);
    if (drain.failedKeys.length > 0) {
      // Chat marks a message seen before our handler runs (and Slack marks the
      // event delivered), so the vendor's retry would be acknowledged and
      // dropped. Forget the failed deliveries; the sink's per-message client
      // nonce still dedupes anything that partly succeeded.
      const state = chat.getState();
      const keys = [...drain.failedKeys, ...(platform.redeliveryKeys?.(payload) ?? [])];
      await Promise.all(keys.map((key) => state.delete(key)));
      return new Response("Inbound processing failed", { status: 500 });
    }
    // Status peeking runs only after the adapter verified and accepted the
    // request — a forged webhook must not be able to flip outbox rows.
    if (platform.peekStatuses && response.status < 300) {
      for (const status of platform.peekStatuses(payload)) await this.sink?.(status);
    }
    return response;
  }

  private toInbound(
    mounted: MountedPlatform,
    threadId: string,
    isDirect: boolean,
    message: Message,
    edited = false,
  ): MessagingInboundMessage | null {
    if (message.author.isMe || message.author.isSystem) return null;
    const { platform } = mounted;
    if (!isDirect && !platform.capabilities.groups) return null;
    if (!isDirect && platform.acceptsGroup?.(message.raw) === false) return null;
    const fromLabel = message.author.fullName || message.author.userName || null;
    const transport = platform.transport?.(message.raw) ?? null;
    const sentAt = platform.sentAt?.(message.raw) ?? null;
    const attachments = inboundAttachments(message);
    const departures = isDirect ? undefined : platform.departures?.(message.raw);
    const rosterAt = isDirect ? undefined : (platform.rosterAt?.(message.raw) ?? undefined);
    const senderUnverified = Boolean(platform.transport && !transportVerifiesSender(transport));
    const base: MessagingInboundMessage = {
      type: "message",
      provider: platform.provider,
      ...(transport ? { transport } : {}),
      ...(senderUnverified ? { senderUnverified: true as const } : {}),
      handle: message.id,
      ...(edited ? { editId: message.metadata.editedAt?.toISOString() ?? randomUUID() } : {}),
      ...(sentAt && !Number.isNaN(sentAt.getTime()) ? { sentAt } : {}),
      threadId: toProviderThreadId(
        mounted,
        platform.normalizeThreadId?.(threadId, message.raw) ?? threadId,
      ),
      isDirect,
      from: message.author.userId,
      fromLabel: fromLabel === message.author.userId ? null : fromLabel,
      channelName: isDirect ? null : (platform.channelName?.(message.raw) ?? null),
      participants: isDirect ? [] : (platform.participants?.(message.raw) ?? []),
      ...(rosterAt ? { rosterAt } : {}),
      content: [
        plainTextWithLinks(message, platform.provider === "lark"),
        ...(attachments.length
          ? message.attachments
              .filter((file) => !file.fetchData && file.url)
              .map((file) => file.url)
          : []),
      ]
        .filter(Boolean)
        .join("\n"),
      mediaUrl: message.attachments.find((attachment) => attachment.url)?.url ?? null,
      ...(attachments.length ? { attachments } : {}),
      ...(!isDirect && message.isMention ? { mentionsBot: true } : {}),
      ...(departures ? { departures } : {}),
    };
    const enrichment = platform.enrichTeamRoom?.(message.raw, base) ?? {};
    return { ...base, ...enrichment };
  }
}

/**
 * One file as its own message. A platform that declares its photo limits shows a common image
 * format under that size inline; everything else is uploaded as a document.
 */
function attachmentMessage(
  photo: MessagingOutbound["photo"],
  body: string,
  file: MessagingOutboundAttachment,
): PostableMarkdown {
  const data = Buffer.from(file.data.buffer, file.data.byteOffset, file.data.byteLength);
  if (photo && data.byteLength <= photo.maxBytes && photo.types.has(file.mimeType)) {
    return {
      markdown: body,
      attachments: [{ type: "image", data, name: file.name, mimeType: file.mimeType }],
    };
  }
  return { markdown: body, files: [{ data, filename: file.name, mimeType: file.mimeType }] };
}

/** Time the platform has to name a group conversation, within its webhook. */
const CHANNEL_NAME_LOOKUP_MS = 1_000;

/** Fills in missing group name and/or roster from the platform, within the webhook budget. */
async function enrichGroupMetadata(
  platform: MessagingPlatform,
  threadId: string,
  inbound: MessagingInboundMessage,
): Promise<MessagingInboundMessage> {
  let next = inbound;
  if (platform.fetchGroupInfo && (!next.channelName || next.participants.length === 0)) {
    const signal = deadlineSignal(CHANNEL_NAME_LOOKUP_MS);
    const info = await bestEffort(
      "look up a group conversation's metadata",
      withAbort((async () => platform.fetchGroupInfo!(threadId))(), signal),
    );
    if (info) {
      next = {
        ...next,
        ...(!next.channelName && info.channelName ? { channelName: info.channelName } : {}),
        ...(next.participants.length === 0 && info.participants?.length
          ? {
              participants: info.participants,
              ...(info.rosterAt ? { rosterAt: info.rosterAt } : {}),
            }
          : {}),
      };
    }
  }
  if (!next.channelName && platform.fetchChannelName) {
    next = { ...next, channelName: await lookUpChannelName(platform, threadId) };
  }
  return next;
}

/** A group conversation's name from the platform, or null when it is slow, fails or has none. */
async function lookUpChannelName(
  platform: MessagingPlatform,
  threadId: string,
): Promise<string | null> {
  const lookup = platform.fetchChannelName;
  if (!lookup) return null;
  const signal = deadlineSignal(CHANNEL_NAME_LOOKUP_MS);
  // Async so a lookup that throws before returning still only leaves the name empty.
  const name = await bestEffort(
    "look up a group conversation's name",
    withAbort((async () => lookup(threadId))(), signal),
  );
  return name ?? null;
}

/** Time the platform has to tell a message's file sizes, within its webhook. */
const ATTACHMENT_SIZE_LOOKUP_MS = 2_000;

/**
 * Asks the platform the size of each downloadable file it left unreported, so the store can
 * refuse one over the limit before downloading it. A slow or failed answer leaves it unknown.
 */
async function fillAttachmentSizes(platform: MessagingPlatform, message: Message): Promise<void> {
  const lookup = platform.attachmentSize;
  if (!lookup) return;
  const unsized = message.attachments.filter(
    (attachment) => attachment.fetchData && attachment.size === undefined,
  );
  if (unsized.length === 0) return;
  const signal = deadlineSignal(ATTACHMENT_SIZE_LOOKUP_MS);
  await Promise.all(
    unsized.map(async (attachment) => {
      const size = await bestEffort(
        "look up the size of an inbound file",
        withAbort(lookup(attachment, signal), signal),
      );
      if (size !== undefined) attachment.size = size;
    }),
  );
}

function inboundAttachments(message: Message): MessagingInboundAttachment[] {
  return message.attachments.flatMap((attachment) => {
    const fetchData = attachment.fetchData;
    if (!fetchData) return [];
    return [
      {
        name: attachment.name || attachment.type,
        mimeType: attachment.mimeType ?? "",
        ...(attachment.size !== undefined ? { size: attachment.size } : {}),
        fetch: async () => new Uint8Array(await fetchData()),
      },
    ];
  });
}

/**
 * The SDK's message.text keeps only a link's label, so a Slack link labelled
 * `example.com/projects/…` reaches the model without its target.
 */
function plainTextWithLinks(message: Message, lark: boolean): string {
  const parts = lark ? getLarkTextParts(message.formatted) : undefined;
  if (parts) {
    const rendered = parts.map((part, index) => {
      if (part.literal) return { value: part.text, addedTarget: false };
      const value = part.text;
      if (!value.trim()) return { value, addedTarget: false };
      const result = renderLinks(parseMarkdown(value));
      const first = result.ast.children.at(0);
      const last = result.ast.children.at(-1);
      const start = first?.position?.start.offset ?? 0;
      const end = last?.position?.end.offset ?? value.length;
      const prefix = value.slice(0, start);
      const previous = parts[index - 1];
      const sameLine = previous?.literal && !previous.text.endsWith("\n") && !prefix.includes("\n");
      const leading = sameLine ? prefix : prefix.replace(/[^\r\n]/g, "");
      let trailing = value.slice(end);
      // Markdown drops spaces at a fragment boundary; preserve them when the
      // next structured item is on the same row.
      if (last?.type === "paragraph" && !trailing && parts[index + 1]?.literal)
        trailing = value.slice(trimEndChars(value, " \t").length);
      // A heading followed by a code row has the same paragraph separation as
      // a heading followed by ordinary text in the SDK's plain-text renderer.
      const headingBreak =
        parts[index + 1]?.literal &&
        result.ast.children.at(-1)?.type === "heading" &&
        trailing === "\n"
          ? "\n"
          : "";
      return {
        value: leading + toPlainText(result.ast) + headingBreak + trailing,
        addedTarget: result.addedTarget,
      };
    });
    return rendered.some((part) => part.addedTarget)
      ? rendered.map((part) => part.value).join("")
      : (message.text ?? "");
  }
  const result = renderLinks(message.formatted);
  return result.addedTarget ? toPlainText(result.ast) : (message.text ?? "");
}

function renderLinks(formatted: Message["formatted"]): {
  ast: Message["formatted"];
  addedTarget: boolean;
} {
  let addedTarget = false;
  const ast = walkAst(structuredClone(formatted), (node) => {
    if (!isLinkNode(node)) return node;
    const label = toPlainText({ type: "root", children: node.children }).trim();
    const bare = node.url.replace(/^(?:https?:\/\/|mailto:)/, "");
    if (!label) {
      addedTarget = true;
      return text(node.url);
    }
    if (label === node.url || label === bare || label === bare.replace(/\/$/, ""))
      return text(label);
    addedTarget = true;
    return text(`${label} (${node.url})`);
  });
  return { ast, addedTarget };
}

export function providerOfThreadId(threadId: string): string {
  // Installed surfaces reserve ~ for the installation namespace.
  return threadId.split(":", 1)[0]?.split("~", 1)[0] ?? "";
}

/** Adapter-native thread id ("telegram:42") → Rakazo thread id ("telegram-work:42"). */
function toProviderThreadId(mounted: MountedPlatform, threadId: string): string {
  const { provider } = mounted.platform;
  if (mounted.adapterName === provider) return threadId;
  const prefix = `${mounted.adapterName}:`;
  return threadId.startsWith(prefix) ? `${provider}:${threadId.slice(prefix.length)}` : threadId;
}

/** Rakazo thread id → the id the platform's adapter and Chat instance expect. */
function toAdapterThreadId(mounted: MountedPlatform, threadId: string): string {
  const { provider } = mounted.platform;
  if (mounted.adapterName === provider) return threadId;
  const prefix = `${provider}:`;
  return threadId.startsWith(prefix)
    ? `${mounted.adapterName}:${threadId.slice(prefix.length)}`
    : threadId;
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      // The abandoned branch must not surface as an unhandled rejection.
      promise.catch(() => undefined);
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Read the body incrementally so an unauthenticated chunked request (no
 * trustworthy Content-Length) is cut off at the cap instead of being
 * buffered whole. Returns null once the cap is exceeded.
 */
export async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * The key Chat.routeIncomingMessage marks a message seen under (chat@4.43,
 * private concurrencyKey). The replay tests fail if an SDK upgrade moves it.
 */
function chatDedupeKey(adapter: Adapter, messageId: string): string {
  const key = `dedupe:${adapter.name}:${messageId}`;
  const scope = adapter.getConcurrencyScope?.();
  return scope === undefined ? key : `concurrency:${JSON.stringify([adapter.name, scope, key])}`;
}

/**
 * A failed platform send, classified for the outbox: give up when
 * `permanent`, otherwise retry no sooner than `retryAfterMs` when set.
 */
export class MessagingSendError extends Error {
  override readonly name = "MessagingSendError";
  readonly permanent: boolean;
  readonly retryAfterMs: number | null;
  /** True when the provider connection is paused: hold pending sends until re-enabled. */
  readonly paused: boolean;

  constructor(
    cause: unknown,
    options: { permanent: boolean; retryAfterMs: number | null; paused?: boolean },
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.permanent = options.permanent;
    this.retryAfterMs = options.retryAfterMs;
    this.paused = options.paused ?? false;
  }
}

function permanentSendError(message: string): MessagingSendError {
  return new MessagingSendError(new Error(message), { permanent: true, retryAfterMs: null });
}

function sendError(platform: MessagingPlatform, error: unknown): MessagingSendError {
  // A value that is not a finite positive number is ignored (the normal retry delay applies), and
  // a large one is capped like any other Retry-After, so the backup job is never scheduled years out.
  const seconds = retryAfterSeconds(error);
  return new MessagingSendError(error, {
    permanent: platform.isPermanentSendError?.(error) ?? false,
    retryAfterMs:
      typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
        ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
        : null,
  });
}
