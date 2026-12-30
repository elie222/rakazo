import { createHmac, timingSafeEqual } from "node:crypto";

export const MAX_MCP_EVENT_TIMESTAMP_SKEW_SECONDS = 300;
const WHSEC_PREFIX = "whsec_";

export interface VerifyMcpEventWebhookInput {
  rawBody: string;
  secret: string;
  webhookId: string | null | undefined;
  webhookTimestamp: string | null | undefined;
  webhookSignature: string | null | undefined;
  nowSeconds?: number;
  maxSkewSeconds?: number;
}

export type VerifyMcpEventWebhookResult =
  | {
      ok: true;
      idempotencyKey: string;
    }
  | {
      ok: false;
      reason:
        | "missing_headers"
        | "invalid_timestamp"
        | "timestamp_out_of_range"
        | "invalid_signature";
    };

function decodeWebhookSecret(secret: string): Buffer {
  if (secret.startsWith(WHSEC_PREFIX)) {
    return Buffer.from(secret.slice(WHSEC_PREFIX.length), "base64");
  }
  return Buffer.from(secret, "utf8");
}

/**
 * Compute a Standard Webhooks `v1,<base64>` HMAC-SHA256 signature for an MCP event delivery.
 */
export function signMcpEventWebhook(input: {
  rawBody: string;
  secret: string;
  webhookId: string;
  webhookTimestamp: string | number;
}): string {
  const key = decodeWebhookSecret(input.secret);
  const signedPayload = `${input.webhookId}.${input.webhookTimestamp}.${input.rawBody}`;
  const digest = createHmac("sha256", key).update(signedPayload).digest("base64");
  return `v1,${digest}`;
}

/**
 * Verify an inbound MCP event webhook delivery (#6709).
 * Enforces timestamp freshness (5-minute window by default), constant-time HMAC
 * verification, and returns `webhookId` as the idempotency key.
 */
export function verifyMcpEventWebhook(
  input: VerifyMcpEventWebhookInput,
): VerifyMcpEventWebhookResult {
  const webhookId = input.webhookId?.trim();
  const webhookTimestamp = input.webhookTimestamp?.trim();
  const webhookSignature = input.webhookSignature?.trim();
  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    return { ok: false, reason: "missing_headers" };
  }

  if (!/^\d+$/.test(webhookTimestamp)) {
    return { ok: false, reason: "invalid_timestamp" };
  }
  const tsSeconds = Number(webhookTimestamp);
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkew = input.maxSkewSeconds ?? MAX_MCP_EVENT_TIMESTAMP_SKEW_SECONDS;
  if (!Number.isSafeInteger(tsSeconds) || Math.abs(nowSeconds - tsSeconds) > maxSkew) {
    return { ok: false, reason: "timestamp_out_of_range" };
  }

  const expected = signMcpEventWebhook({
    rawBody: input.rawBody,
    secret: input.secret,
    webhookId,
    webhookTimestamp,
  }).slice(3);
  const expectedBuf = Buffer.from(expected, "utf8");

  for (const candidate of webhookSignature.split(/\s+/)) {
    const [version, sig] = candidate.split(",", 2);
    if (version !== "v1" || !sig) continue;
    const candidateBuf = Buffer.from(sig, "utf8");
    if (candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf)) {
      return { ok: true, idempotencyKey: webhookId };
    }
  }

  return { ok: false, reason: "invalid_signature" };
}
