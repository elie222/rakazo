import { createHash } from "node:crypto";
import { cancelResponseBody, parseRetryAfter } from "@rakazo/core";
import type {
  Adapter,
  AdapterPostableMessage,
  ChatInstance,
  FormattedContent,
  RawMessage,
  ThreadInfo,
  WebhookOptions,
} from "chat";
import {
  Message,
  NotImplementedError,
  paragraph,
  root,
  stringifyMarkdown,
  text as textNode,
} from "chat";
import {
  asRecord,
  MESSAGING_SEND_TIMEOUT_MS,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";
import {
  isWhatsAppRecipientEligible,
  normalizeWhatsAppE164,
  normalizeWhatsAppPhoneDigits,
} from "./linq-whatsapp-eligibility.js";
import { verifyLinqWhatsAppWebhook } from "./linq-whatsapp-webhook.js";

const DEFAULT_LINQ_WHATSAPP_BASE_URL = "https://whatsapp.messages.api.linqapp.com/v1";
export const LINQ_WHATSAPP_TEXT_LIMIT = 4_096;
export const LINQ_WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;

const IDEMPOTENCY_MAX_LEN = 255;
const PRINTABLE_ASCII_NONSPACE = /^[!-~]+$/;

/** Typed error returned by the Linq WhatsApp Beta REST API (`ErrorEnvelope`). */
export class LinqWhatsAppApiError extends Error {
  readonly status: number;
  readonly code?: number | undefined;
  readonly retryAfter?: number | undefined;
  readonly requestId?: string | undefined;

  constructor(
    message: string,
    options: {
      status: number;
      code?: number | undefined;
      retryAfter?: number | undefined;
      requestId?: string | undefined;
    },
  ) {
    super(message);
    this.name = "LinqWhatsAppApiError";
    this.status = options.status;
    this.code = options.code;
    this.retryAfter = options.retryAfter;
    this.requestId = options.requestId;
  }
}

/**
 * Classifies Linq WhatsApp Beta API errors:
 * - `2036` (`outside_customer_window`), `1xxx`, `2xxx`, `4xxx` are permanent.
 * - `3xxx`, HTTP `429`, `5xx`, and network/timeout errors remain retryable.
 */
export function isPermanentLinqWhatsAppSendError(error: unknown): boolean {
  if (!(error instanceof LinqWhatsAppApiError)) return false;
  if (error.status === 429 || error.status >= 500) return false;
  if (error.code !== undefined) {
    if (error.code === 2036) return true;
    if (error.code >= 1000 && error.code < 3000) return true;
    if (error.code >= 3000 && error.code < 4000) return false;
    if (error.code >= 4000 && error.code < 5000) return true;
  }
  return (
    error.status === 400 ||
    error.status === 401 ||
    error.status === 403 ||
    error.status === 404 ||
    error.status === 422
  );
}

/** Formats an outbox key to match Linq WhatsApp's `Idempotency-Key` grammar (`^[!-~]{1,255}$`). */
export function formatLinqWhatsAppIdempotencyKey(key: string): string {
  const safe = PRINTABLE_ASCII_NONSPACE.test(key)
    ? key
    : key.replace(/[^!-~]+/g, "_").replace(/^_+|_+$/g, "") || "key";
  if (safe.length <= IDEMPOTENCY_MAX_LEN) return safe;
  const digest = createHash("sha256").update(key).digest("hex");
  return `${safe.slice(0, IDEMPOTENCY_MAX_LEN - digest.length - 1)}:${digest}`;
}

interface LinqWhatsAppThreadId {
  chatId: string;
}

interface LinqWhatsAppAdapterConfig {
  apiKey: string;
  signingSecrets: readonly string[];
  phoneNumber: string;
  allowedMarkets: ReadonlySet<string>;
  allowedRecipients?: ReadonlySet<string> | undefined;
  baseUrl?: string | undefined;
  fetch?: typeof globalThis.fetch | undefined;
}

/**
 * Chat SDK adapter for Linq's separate WhatsApp Beta API (`whatsapp.messages.api.linqapp.com/v1`).
 * Supports plain-text replies inside the 24-hour customer service window with Standard Webhooks
 * verification (including secret rotation) and strict Meta AI Provider market/recipient gating.
 */
export class LinqWhatsAppAdapter implements Adapter<LinqWhatsAppThreadId, unknown> {
  readonly name = "linq-whatsapp";
  readonly userName = "rakazo";

  private chat: ChatInstance | null = null;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(private readonly config: LinqWhatsAppAdapterConfig) {
    this.baseUrl = (config.baseUrl ?? DEFAULT_LINQ_WHATSAPP_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = config.fetch ?? globalThis.fetch;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
  }

  encodeThreadId(platformData: LinqWhatsAppThreadId): string {
    return `${this.name}:${platformData.chatId}`;
  }

  decodeThreadId(threadId: string): LinqWhatsAppThreadId {
    const prefix = `${this.name}:`;
    if (!threadId.startsWith(prefix)) {
      throw new Error(`Invalid Linq WhatsApp thread ID: ${threadId}`);
    }
    const chatId = threadId.slice(prefix.length);
    if (!chatId) throw new Error(`Invalid Linq WhatsApp thread ID: ${threadId}`);
    return { chatId };
  }

  isDM(threadId: string): boolean {
    try {
      return Boolean(this.decodeThreadId(threadId).chatId);
    } catch {
      return false;
    }
  }

  channelIdFromThreadId(threadId: string): string {
    return threadId;
  }

  renderFormatted(content: FormattedContent): string {
    return stringifyMarkdown(content).trim();
  }

  async openDM(_userId: string): Promise<string> {
    throw new Error(
      "Linq WhatsApp is reply-only; wait for an inbound customer message before sending.",
    );
  }

  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    const rawBody = await request.text();
    if (!verifyLinqWhatsAppWebhook(request.headers, rawBody, this.config.signingSecrets)) {
      return new Response("Invalid Linq WhatsApp webhook signature", { status: 401 });
    }
    let event: unknown;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    const envelope = asRecord(event);
    const type = envelope ? stringField(envelope, "type") : undefined;
    // Delivery statuses are parsed via peekStatuses; other event types (chat.window.opened,
    // template.updated, chat.read, future types) are safely acknowledged and ignored.
    if (!this.chat || type !== "message.received") {
      return new Response("OK", { status: 200 });
    }

    const data = asRecord(envelope?.data);
    const message = asRecord(data?.message);
    if (!data || !message) return new Response("OK", { status: 200 });
    if (stringField(message, "direction") !== "inbound") return new Response("OK", { status: 200 });

    const messageId = stringField(message, "id");
    const chatId = stringField(message, "chat_id") ?? stringField(data, "chat_id");
    if (!messageId || !chatId) return new Response("OK", { status: 200 });

    // Verify our sending line and resolve customer identity/kind (falling back to GET /v1/chats/{chat}
    // when older retained events omit customer or customer_kind).
    let lineFrom = normalizeWhatsAppE164(stringField(message, "from"));
    let customer = stringField(data, "customer");
    let customerKind = stringField(data, "customer_kind");

    if (!customer || !customerKind || !lineFrom) {
      let chatRecord: { customer?: string; customerKind?: string; from?: string } | null;
      try {
        chatRecord = await this.fetchChat(chatId);
      } catch {
        // Transient lookup failure (429/5xx/network): return 503 so Linq retries delivery.
        return new Response("Unable to resolve WhatsApp chat", { status: 503 });
      }
      if (chatRecord) {
        customer ??= chatRecord.customer;
        customerKind ??= chatRecord.customerKind;
        lineFrom ??= chatRecord.from ?? null;
      }
    }

    if (!lineFrom || lineFrom !== this.config.phoneNumber) {
      return new Response("OK", { status: 200 });
    }
    if (
      !customer ||
      !isWhatsAppRecipientEligible({
        customer,
        customerKind,
        allowedMarkets: this.config.allowedMarkets,
        allowedRecipients: this.config.allowedRecipients,
      })
    ) {
      return new Response("OK", { status: 200 });
    }

    const canonicalCustomer = normalizeWhatsAppPhoneDigits(customer);
    if (!canonicalCustomer) return new Response("OK", { status: 200 });

    const text = extractInboundTextParts(message.parts);
    const hasParts = Array.isArray(message.parts) && message.parts.length > 0;
    // Allow eligible non-text inbound messages through with empty text so direct intake still
    // advances lastInboundAt (reopening the 24-hour window) without starting a turn or fetching media.
    if (!text && !hasParts) return new Response("OK", { status: 200 });

    const createdAt =
      parseIsoDate(stringField(message, "created_at")) ??
      parseIsoDate(stringField(envelope!, "timestamp"));
    const threadId = this.encodeThreadId({ chatId });
    const parsed = new Message({
      id: messageId,
      threadId,
      text,
      formatted: root(text ? [paragraph([textNode(text)])] : []),
      raw: event,
      author: {
        userId: canonicalCustomer,
        userName: canonicalCustomer,
        fullName: canonicalCustomer,
        isBot: false,
        isMe: false,
      },
      metadata: {
        dateSent: createdAt ?? new Date(),
        edited: false,
      },
      attachments: [],
    });

    this.chat.processMessage(this, threadId, async () => parsed, options);
    return new Response("OK", { status: 200 });
  }

  /** Sends one plain-text message in an existing WhatsApp chat with an `Idempotency-Key` header. */
  async postOnce(
    threadId: string,
    message: string | { markdown: string },
    idempotencyKey?: string,
  ): Promise<{ id: string }> {
    const { chatId } = this.decodeThreadId(threadId);
    const text = (typeof message === "string" ? message : message.markdown).trim();
    if (!text) {
      throw new LinqWhatsAppApiError("Linq WhatsApp message text cannot be empty", {
        status: 400,
      });
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${this.config.apiKey}`,
      "content-type": "application/json",
    };
    if (idempotencyKey) {
      headers["idempotency-key"] = formatLinqWhatsAppIdempotencyKey(idempotencyKey);
    }

    const response = await this.fetchImpl(
      `${this.baseUrl}/chats/${encodeURIComponent(chatId)}/messages`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ parts: [{ type: "text", body: text }] }),
        signal: AbortSignal.timeout(MESSAGING_SEND_TIMEOUT_MS),
      },
    );

    const payload = await readJsonSafe(response);
    if (!response.ok) {
      throw buildApiError(response, payload);
    }

    const accepted = asRecord(payload);
    const id = accepted ? stringField(accepted, "id") : undefined;
    if (!id) {
      throw new LinqWhatsAppApiError("Linq WhatsApp response omitted message id", {
        status: 502,
      });
    }
    return { id };
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<unknown>> {
    const text =
      typeof message === "string"
        ? message
        : "markdown" in message && typeof message.markdown === "string"
          ? message.markdown
          : "raw" in message && typeof message.raw === "string"
            ? message.raw
            : "";
    const sent = await this.postOnce(threadId, text);
    return { id: sent.id, threadId, raw: sent };
  }

  async editMessage(): Promise<RawMessage<unknown>> {
    throw new NotImplementedError("Linq WhatsApp does not support editing messages");
  }

  async deleteMessage(): Promise<void> {
    throw new NotImplementedError("Linq WhatsApp does not support deleting messages");
  }

  async addReaction(): Promise<void> {
    throw new NotImplementedError("Linq WhatsApp reactions are not enabled");
  }

  async removeReaction(): Promise<void> {
    throw new NotImplementedError("Linq WhatsApp reactions are not enabled");
  }

  async startTyping(): Promise<void> {
    // Outbound typing is intentionally omitted in Stage 2 text-only scope.
  }

  async fetchMessages() {
    return { messages: [] };
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    return {
      id: threadId,
      channelId: threadId,
      isDM: true,
      metadata: {},
    };
  }

  parseMessage(_raw: unknown): Message<unknown> {
    throw new NotImplementedError("parseMessage is handled in handleWebhook");
  }

  private async fetchChat(
    chatId: string,
  ): Promise<{ customer?: string; customerKind?: string; from?: string } | null> {
    const response = await this.fetchImpl(`${this.baseUrl}/chats/${encodeURIComponent(chatId)}`, {
      method: "GET",
      headers: { authorization: `Bearer ${this.config.apiKey}` },
      signal: AbortSignal.timeout(MESSAGING_SEND_TIMEOUT_MS),
    });
    if (response.status === 404) {
      cancelResponseBody(response);
      return null;
    }
    if (!response.ok) {
      cancelResponseBody(response);
      throw new LinqWhatsAppApiError(`Linq WhatsApp chat lookup failed (${response.status})`, {
        status: response.status,
      });
    }
    const record = asRecord(await readJsonSafe(response));
    if (!record) return null;
    return {
      customer: stringField(record, "customer"),
      customerKind: stringField(record, "customer_kind"),
      from: normalizeWhatsAppE164(stringField(record, "from")) ?? undefined,
    };
  }
}

/** Provider-reported message timestamp from a Linq WhatsApp `AccountEvent`. */
export function linqWhatsAppSentAt(raw: unknown): Date | null {
  const envelope = asRecord(raw);
  if (!envelope) return null;
  const data = asRecord(envelope.data);
  const message = asRecord(data?.message);
  return (
    parseIsoDate(stringField(message ?? {}, "created_at")) ??
    parseIsoDate(stringField(envelope, "timestamp"))
  );
}

function extractInboundTextParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .flatMap((part) => {
      const record = asRecord(part);
      if (record?.type !== "text") return [];
      const body = stringField(record, "body");
      return body ? [body] : [];
    })
    .join("\n")
    .trim();
}

function parseIsoDate(value: string | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function readJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function buildApiError(response: Response, payload: unknown): LinqWhatsAppApiError {
  const envelope = asRecord(payload);
  const body = asRecord(envelope?.error);
  const code = typeof body?.code === "number" ? body.code : undefined;
  const message =
    stringField(body ?? {}, "message") ?? `Linq WhatsApp API error (${response.status})`;
  const requestId = stringField(envelope ?? {}, "request_id");

  let retryAfter: number | undefined;
  if (
    typeof body?.retry_after === "number" &&
    Number.isFinite(body.retry_after) &&
    body.retry_after > 0
  ) {
    retryAfter = Math.ceil(body.retry_after);
  } else {
    const headerMs = parseRetryAfter(response.headers.get("retry-after"));
    if (headerMs !== undefined && headerMs > 0) retryAfter = Math.ceil(headerMs / 1000);
  }

  return new LinqWhatsAppApiError(message, {
    status: response.status,
    code,
    retryAfter,
    requestId,
  });
}
