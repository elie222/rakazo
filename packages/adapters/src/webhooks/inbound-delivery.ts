import { createHash } from "node:crypto";

export type InboundSource =
  | "webhook"
  | "github"
  | "messaging"
  | "email"
  | "space_event"
  | "app_trigger";

/** Idempotency key of a messaging wake: one per provider message. */
export function messagingWakeIdempotencyKey(provider: string, handle: string): string {
  return `${provider}:${handle}`;
}

export function inboundDeliveryClientNonce(
  source: InboundSource,
  botId: string,
  idempotencyKey: string,
): string {
  return `${source}:${botId}:${createHash("sha256").update(idempotencyKey).digest("base64url")}`;
}

/** Idempotency key of an event's deliveries: its own for the first, then numbered from 1. */
export function eventDeliveryKey(idempotencyKey: string, index: number): string {
  return index ? `${idempotencyKey}\0${index}` : idempotencyKey;
}
