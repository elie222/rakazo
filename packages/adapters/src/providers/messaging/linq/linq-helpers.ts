import { createHash } from "node:crypto";
import type { MessagingOutbound, MessagingOutboundStatus } from "@rakazo/adapter-kit";
import { parseRetryAfter } from "@rakazo/core";
import { splitMarkdown } from "../../../messaging/markdown-split.js";
import { asRecord, stringField } from "../../../messaging/messaging-platform-descriptor.js";

/**
 * SMS-safe reply budgets: 1,500 chars fits 10 GSM-7 segments (below common 1,600-char carrier
 * caps); 670 UTF-16 code units fits 10 UCS-2 segments when Unicode (emoji, CJK, etc.) is present.
 */
export const LINQ_GSM7_LIMIT = 1_500;
export const LINQ_UCS2_LIMIT = 670;

const E164_PATTERN = /^\+[1-9]\d{6,14}$/;
const LINQ_IDEMPOTENCY_MAX_LEN = 255;

/** GSM 03.38 basic character set + common extension table characters. */
const GSM7_CHARS = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà^{}\\[~]|€",
);

export function isGsm7Text(text: string): boolean {
  for (const ch of text) {
    if (!GSM7_CHARS.has(ch)) return false;
  }
  return true;
}

/** Normalizes a phone number into strict E.164 (+<digits>) or returns null if invalid. */
export function normalizeE164(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Preserve leading '+' and strip common display separators only when clearly formatted as a phone.
  const compact = trimmed.startsWith("+")
    ? `+${trimmed.slice(1).replace(/[\s().-]/g, "")}`
    : trimmed.replace(/[\s().-]/g, "");
  return E164_PATTERN.test(compact) ? compact : null;
}

/** Keeps Linq's `idempotency_key` deterministic and within the 255-character API limit. */
export function clampLinqIdempotencyKey(key: string): string {
  if (key.length <= LINQ_IDEMPOTENCY_MAX_LEN) return key;
  const digest = createHash("sha256").update(key).digest("hex");
  return `${key.slice(0, LINQ_IDEMPOTENCY_MAX_LEN - digest.length - 1)}:${digest}`;
}

/** GSM 03.38 extension-table characters occupy 2 septets on the wire (ESC + code). */
const GSM7_EXTENSION_PATTERN = /[\^{}\\[~\]|€]/g;

/** Counts true GSM-7 septets (2 for extension-table characters, 1 for basic characters). */
export function gsm7SeptetLength(text: string): number {
  return text.replace(GSM7_EXTENSION_PATTERN, "xx").length;
}

/** Splits long replies at SMS-safe boundaries while keeping Unicode grapheme clusters intact. */
function splitLinqReply(body: string): string[] {
  if (isGsm7Text(body)) {
    return splitMarkdown(body, {
      limit: LINQ_GSM7_LIMIT,
      sent: (part) => [part.replace(GSM7_EXTENSION_PATTERN, "xx")],
    });
  }
  return splitMarkdown(body, { limit: LINQ_UCS2_LIMIT, sent: (part) => [part] });
}

export const linqOutbound: MessagingOutbound = {
  markdown: false,
  split: splitLinqReply,
};

/** Maps Linq's service value to Rakazo's user-facing transport label when recognized. */
export function linqTransport(raw: unknown): string | null {
  const record = asRecord(raw);
  if (!record) return null;
  const service =
    stringField(record, "service") ??
    stringField(asRecord(record.message) ?? {}, "service") ??
    stringField(asRecord(record.sender_handle) ?? {}, "service");
  return service === "iMessage" || service === "SMS" || service === "RCS" ? service : null;
}

/** Provider-reported send time for an inbound Linq message (null when absent or invalid). */
export function linqSentAt(raw: unknown): Date | null {
  const record = asRecord(raw);
  if (!record) return null;
  const value =
    stringField(record, "sent_at") ??
    stringField(asRecord(record.message) ?? {}, "sent_at") ??
    stringField(record, "received_at");
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Extracts our receiving line's E.164 phone number from a Linq webhook event payload. */
export function linqEventOwnerPhone(data: unknown): string | null {
  const record = asRecord(data);
  if (!record) return null;
  const chat = asRecord(record.chat);
  const ownerHandle = asRecord(chat?.owner_handle);
  const recipientHandle = asRecord(record.recipient_handle);
  return normalizeE164(
    stringField(ownerHandle ?? {}, "handle") ??
      stringField(recipientHandle ?? {}, "handle") ??
      stringField(record, "recipient_phone"),
  );
}

/** Extracts the customer's normalized E.164 phone number from a Linq inbound message payload. */
export function linqEventSenderPhone(data: unknown): string | null {
  const record = asRecord(data);
  if (!record) return null;
  const senderHandle = asRecord(record.sender_handle);
  const fromHandle = asRecord(record.from_handle);
  return normalizeE164(
    stringField(senderHandle ?? {}, "handle") ??
      stringField(fromHandle ?? {}, "handle") ??
      stringField(record, "from"),
  );
}

const LINQ_STATUS_EVENTS: Readonly<Record<string, string>> = {
  "message.sent": "SENT",
  "message.delivered": "DELIVERED",
  "message.read": "READ",
  "message.failed": "FAILED",
};

/**
 * Parses signed Linq delivery-status webhooks (`message.sent`, `message.delivered`, `message.read`,
 * `message.failed`) into Rakazo outbox status events, scoped to the configured line when reported.
 */
export function parseLinqStatuses(
  payload: unknown,
  configuredLineNumber?: string,
): MessagingOutboundStatus[] {
  const envelope = asRecord(payload);
  if (!envelope) return [];
  const eventType = stringField(envelope, "event_type");
  const status = eventType ? LINQ_STATUS_EVENTS[eventType] : undefined;
  if (!status) return [];
  const data = asRecord(envelope.data);
  if (!data) return [];
  if (configuredLineNumber) {
    const owner = linqEventOwnerPhone(data);
    if (owner !== configuredLineNumber) return [];
  }
  const message = asRecord(data.message);
  const handle =
    stringField(data, "id") ?? stringField(data, "message_id") ?? stringField(message ?? {}, "id");
  if (!handle) return [];
  const transport = linqTransport(data);
  const errorRecord = asRecord(data.error);
  const rawCode = data.code ?? errorRecord?.code;
  const errorCode =
    status === "FAILED" && (typeof rawCode === "number" || typeof rawCode === "string")
      ? String(rawCode)
      : undefined;
  return [
    {
      type: "status",
      provider: "linq",
      handle,
      status,
      ...(transport ? { transport } : {}),
      ...(errorCode ? { errorCode } : {}),
    },
  ];
}

/** HTTP 400/401/403/404/422 from Linq cannot succeed on retry; 429 and 5xx remain retryable. */
export function isPermanentLinqSendError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 422;
}

/** Extracts `Retry-After` seconds from a Stainless SDK APIError when present on 429/503 responses. */
export function extractRetryAfterSeconds(error: unknown): number | undefined {
  const record = asRecord(error);
  if (!record) return undefined;
  if (typeof record.retryAfter === "number" && Number.isFinite(record.retryAfter)) {
    return record.retryAfter;
  }
  const headers = record.headers;
  const headerValue =
    headers instanceof Headers
      ? headers.get("retry-after")
      : asRecord(headers)
        ? (stringField(asRecord(headers)!, "retry-after") ??
          stringField(asRecord(headers)!, "Retry-After"))
        : undefined;
  const ms = parseRetryAfter(headerValue);
  return ms !== undefined && ms > 0 ? Math.ceil(ms / 1000) : undefined;
}
