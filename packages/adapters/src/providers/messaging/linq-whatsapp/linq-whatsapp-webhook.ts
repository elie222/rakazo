import { createHmac } from "node:crypto";
import type { MessagingOutboundStatus } from "@rakazo/adapter-kit";
import { asRecord } from "@rakazo/core";
import { secretEquals } from "@rakazo/core/node/secret-equals";
import { stringField } from "../../../messaging/messaging-platform-descriptor.js";
import { normalizeWhatsAppE164 } from "./linq-whatsapp-eligibility.js";

/** Standard Webhooks replay window (5 minutes). */
const WEBHOOK_TOLERANCE_SECONDS = 300;

const STANDARD_WEBHOOK_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Decodes a Standard Webhooks signing secret (`whsec_<base64>` or raw base64), or null if malformed. */
export function decodeStandardWebhookSecret(secret: string): Buffer | null {
  const trimmed = secret.trim();
  if (!trimmed) return null;
  const body = trimmed.startsWith("whsec_") ? trimmed.slice("whsec_".length) : trimmed;
  if (!body || body.length % 4 === 1 || !STANDARD_WEBHOOK_BASE64.test(body)) return null;
  const decoded = Buffer.from(body, "base64");
  return decoded.byteLength > 0 ? decoded : null;
}

/**
 * Verifies a Linq WhatsApp Standard Webhooks request (`webhook-id`, `webhook-timestamp`,
 * `webhook-signature`) against one or more active signing secrets so secret rotation stays zero-downtime.
 */
export function verifyLinqWhatsAppWebhook(
  headers: Headers,
  rawBody: string,
  secrets: readonly string[],
  nowMs = Date.now(),
): boolean {
  const webhookId = headers.get("webhook-id")?.trim();
  const timestampHeader = headers.get("webhook-timestamp")?.trim();
  const signatureHeader = headers.get("webhook-signature")?.trim();
  if (!webhookId || !timestampHeader || !signatureHeader) return false;
  if (!/^\d+$/.test(timestampHeader)) return false;

  const timestampSec = Number(timestampHeader);
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - timestampSec) > WEBHOOK_TOLERANCE_SECONDS) return false;

  const decodedSecrets = secrets
    .map(decodeStandardWebhookSecret)
    .filter((key): key is Buffer => key !== null);
  if (decodedSecrets.length === 0) return false;

  const signedContent = `${webhookId}.${timestampHeader}.${rawBody}`;
  const expectedBuffers = decodedSecrets.map((key) =>
    createHmac("sha256", key).update(signedContent).digest(),
  );

  for (const token of signatureHeader.split(/\s+/)) {
    const comma = token.indexOf(",");
    if (comma <= 0) continue;
    const version = token.slice(0, comma);
    const sigBase64 = token.slice(comma + 1);
    if (version !== "v1" || !sigBase64) continue;
    const provided = Buffer.from(sigBase64, "base64");
    for (const expected of expectedBuffers) {
      if (secretEquals(provided, expected)) {
        return true;
      }
    }
  }
  return false;
}

const WHATSAPP_STATUS_EVENTS: Readonly<Record<string, string>> = {
  "message.sent": "SENT",
  "message.delivered": "DELIVERED",
  "message.read": "READ",
  "message.failed": "FAILED",
};

/**
 * Parses signed Linq WhatsApp `AccountEvent` delivery-status webhooks (`message.sent`,
 * `message.delivered`, `message.read`, `message.failed`) into provider-scoped outbox status events.
 * Branches only on event `type` and optional structured `failure.code`, never on `failure.message`.
 */
export function parseLinqWhatsAppStatuses(
  payload: unknown,
  configuredPhoneNumber?: string,
): MessagingOutboundStatus[] {
  const envelope = asRecord(payload);
  if (!envelope) return [];
  const type = stringField(envelope, "type");
  const status = type ? WHATSAPP_STATUS_EVENTS[type] : undefined;
  if (!status) return [];

  const data = asRecord(envelope.data);
  if (!data) return [];
  const message = asRecord(data.message);
  if (configuredPhoneNumber) {
    const rawFrom = stringField(message ?? {}, "from") ?? stringField(data, "from");
    if (normalizeWhatsAppE164(rawFrom) !== configuredPhoneNumber) return [];
  }

  const handle = stringField(message ?? {}, "id") ?? stringField(data, "message_id");
  if (!handle) return [];

  const failure = asRecord(message?.failure) ?? asRecord(data.failure);
  const errorCode = status === "FAILED" ? stringField(failure ?? {}, "code") : undefined;

  return [
    {
      type: "status",
      provider: "linq-whatsapp",
      handle,
      status,
      ...(errorCode ? { errorCode } : {}),
    },
  ];
}
