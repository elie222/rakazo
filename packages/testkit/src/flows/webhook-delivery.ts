import { createHmac, randomUUID } from "node:crypto";
import type { FlowEvidence } from "./flow.js";
import { check } from "./flow.js";

/**
 * Headers a Standard Webhooks sender puts on a delivery: a fresh id, the current time and
 * `v1,` + base64 HMAC-SHA256 of `{id}.{timestamp}.{body}` keyed with the key's own bytes.
 */
export function signedWebhookHeaders(
  key: string,
  body: string,
  nowMs = Date.now(),
  id = `msg_${randomUUID()}`,
): Record<string, string> {
  const timestamp = String(Math.floor(nowMs / 1000));
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`,
  };
}

/** Every delivery reached a webhook routine and was accepted. */
export function webhookDeliveriesAccepted(webhook: NonNullable<FlowEvidence<unknown>["webhook"]>) {
  const refused = webhook.deliveries.filter(
    (delivery) => delivery.status !== 200 || delivery.ignored,
  );
  return check(
    "webhook-deliveries-accepted",
    webhook.routineReady && webhook.deliveries.length > 0 && refused.length === 0,
    !webhook.routineReady
      ? "no active routine runs on webhook deliveries"
      : refused.length
        ? `${refused.length} of ${webhook.deliveries.length} refused or ignored`
        : `${webhook.deliveries.length} accepted`,
  );
}
