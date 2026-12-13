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

/**
 * Setup and delivery apart: a conversation that left no routine on webhook deliveries is a setup
 * failure, separate from deliveries the routine refused or no run ever took.
 */
export function webhookDeliveriesAccepted(webhook: NonNullable<FlowEvidence<unknown>["webhook"]>) {
  if (!webhook.routineReady)
    return check(
      "webhook-routine-set-up",
      false,
      "setup made no active routine on webhook deliveries, so none were posted",
    );
  const refused = webhook.deliveries.filter(
    (delivery) => delivery.status !== 200 || delivery.ignored,
  );
  return check(
    "webhook-deliveries-accepted",
    webhook.deliveries.length > 0 && refused.length === 0 && webhook.stranded === 0,
    [
      refused.length
        ? `${refused.length} of ${webhook.deliveries.length} refused or ignored`
        : `${webhook.deliveries.length} accepted`,
      webhook.stranded ? `${webhook.stranded} never reached a run` : "",
    ]
      .filter(Boolean)
      .join("; "),
  );
}
